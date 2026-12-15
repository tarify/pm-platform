/**
 * Unified console application controller (I012, Console).
 *
 * The controller is the only place that translates user intent into SDK calls:
 * - it owns the in-memory session token and the only SDK client;
 * - it keeps the authoritative project revision, bounded entity collections,
 *   route, dialog and form drafts in one immutable-ish model;
 * - it serializes writes through a single busy flag, re-reads the authoritative
 *   snapshot after every successful command and never treats a write
 *   `newRevision` (especially an idempotent replay) as the current revision;
 * - it preserves drafts across revision conflicts, validation, permission and
 *   transport errors, and only discards a draft on explicit cancellation.
 *
 * Views are expected to render the model and call `actions`; they must not
 * import Core, Storage or Server code. The controller itself only imports the
 * public SDK root and console-internal modules.
 */
import { createPmClient, PmApiError } from "@pm-platform/sdk";
import type {
  ApiBootstrapResult,
  ApiBriefEntry,
  ApiEntityHistoryEntry,
  ApiEntityVersionRef,
  ApiMembershipMutationResult,
  ApiWriteResult,
  AuditDetailQuery,
  CaptureBriefInput,
  CreateItemInput,
  CreateMilestoneInput,
  ItemCompletionInput,
  MembershipRole,
  PmClient,
  PmClientOptions,
  PrepareReleaseInput,
  RecordDecisionInput,
  SdkFetch,
  SdkRequest,
} from "@pm-platform/sdk";
import {
  EMPTY_COLLECTION,
  emptyDrafts,
  type BlockDraft,
  type BootstrapDraft,
  type BriefDraft,
  type CompletionDraft,
  type ConnectInput,
  type ConsoleActions,
  type ConsoleConnection,
  type ConsoleController,
  type ConsoleControllerOptions,
  type ConsoleDialog,
  type ConsoleDrafts,
  type ConsoleIssue,
  type ConsoleModel,
  type ConsoleNotice,
  type ConsoleRoute,
  type AgentAuthorizeContextResult,
  type AgentAuthorizeGrantResult,
  type AgentAuthorizePort,
  type AgentAuthorizeRequest,
  type DecisionDraft,
  type DraftKind,
  type DraftPatch,
  type ItemDraft,
  type ManageAccess,
  type MilestoneDraft,
  type ReleaseDraft,
  type ReleaseItemDecision,
} from "../contracts.js";
import {
  agentAuthorizeErrorMessage,
  authorizeBody,
  contextBody,
  decodeContext,
  decodeGrant,
} from "../app/agent-authorize.js";
import {
  adminHash,
  consoleHash,
  parseConsoleRoute,
  sameConsoleRoute,
  WELCOME_ROUTE,
} from "../router.js";
import { statusLabel } from "../ui/labels.js";
import {
  loadProjectData,
  StaleProjectLoad,
  type MembershipRead,
} from "./loader.js";
import { ConsoleSession } from "./session.js";
import { ConsoleStorage } from "./storage.js";

type MutableDrafts = {
  -readonly [K in DraftKind]: ConsoleDrafts[K];
};

interface PendingIntent {
  readonly key: string;
  readonly fingerprint: string;
}

/** Every write envelope the console can receive; success handling ignores it. */
type WriteResult =
  | ApiWriteResult
  | ApiMembershipMutationResult

interface WriteRequest {
  readonly actionId: string;
  readonly label: string;
  readonly key: string;
  readonly fingerprint: string;
  readonly projectId: string;
  readonly owner: number;
  readonly replay: (idempotencyKey: string) => Promise<WriteResult>;
  readonly successMessage: string;
  readonly draftToClear: DraftKind | null;
  /**
   * Set only for membership commands: the server accepting one proves the
   * caller is a manager, and a 403 proves it is not.
   */
  readonly provesManager?: boolean;
}

type RetryIntent =
  | (WriteRequest & {
      readonly type: "write";
    })
  | {
      readonly type: "bootstrap";
      readonly actionId: string;
      readonly label: string;
      readonly key: string;
      readonly fingerprint: string;
      readonly owner: number;
      readonly replay: (
        idempotencyKey: string,
      ) => Promise<ApiBootstrapResult>;
    };

interface ProjectContext {
  readonly client: PmClient;
  readonly projectId: string;
}

class InputError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "InputError";
    this.code = code;
  }
}

const MAX_ISSUE_MESSAGE_LENGTH = 400;
const DATE_INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;

/**
 * How long a success/info notice stays on screen (I121).
 *
 * A transient notice is an acknowledgement, not a record: it must disappear on
 * its own so a stale "已发布" toast cannot be mistaken for the current state.
 * Conflicts and errors never expire — they still need a decision — and the
 * manual close button stays available for the whole window.
 */
const NOTICE_AUTO_DISMISS_MS = 5000;
/** Timeline reads page through bounded batches; this caps one expand action. */
const TIMELINE_PAGE_SIZE = 100;
const TIMELINE_MAX_PAGES = 10;

function getBrowserWindow(): Window | null {
  const candidate = (globalThis as { readonly window?: unknown }).window;
  if (typeof candidate !== "object" || candidate === null) {
    return null;
  }
  return candidate as Window;
}

function readLocationHash(windowRef: Window | null): string {
  if (windowRef === null) {
    return "";
  }
  try {
    return windowRef.location.hash;
  } catch {
    return "";
  }
}

function writeLocationHash(windowRef: Window | null, hash: string): void {
  if (windowRef === null) {
    return;
  }
  try {
    if (windowRef.location.hash !== hash) {
      windowRef.location.hash = hash;
    }
  } catch {
    // A non-assignable location is non-fatal: the in-memory route still works.
  }
}

/**
 * Restores the URL without adding a new history entry. Used when a dirty-draft
 * guard rejects a Back/hash navigation: replacing the failed entry avoids a
 * Back/restore loop while the drawer remains open.
 */
function restoreLocationHash(windowRef: Window | null, hash: string): void {
  if (windowRef === null) {
    return;
  }
  try {
    if (windowRef.location.hash === hash) {
      return;
    }
    windowRef.history.replaceState(null, "", hash);
  } catch {
    writeLocationHash(windowRef, hash);
  }
}

function defaultOrigin(windowRef: Window | null): string {
  if (windowRef === null) {
    return "";
  }
  try {
    const origin = windowRef.location.origin;
    return typeof origin === "string" ? origin : "";
  } catch {
    return "";
  }
}

/**
 * Cookie sessions only exist on the page origin. A cross-origin API keeps the
 * in-memory Bearer fallback by design.
 */
function isSameOrigin(baseUrl: string, windowRef: Window | null): boolean {
  if (windowRef === null) {
    return false;
  }
  try {
    const target = new URL(baseUrl, windowRef.location.href);
    return target.origin === windowRef.location.origin;
  } catch {
    return false;
  }
}

/**
 * Default secure ID source. `Math.random` is deliberately not a fallback:
 * entity IDs and idempotency keys must not be predictable. Environments
 * without either Web Crypto API fail loudly instead of degrading silently.
 */
function defaultIdGenerator(): string {
  const cryptoObject = (
    globalThis as {
      readonly crypto?: {
        readonly randomUUID?: () => string;
        readonly getRandomValues?: (array: Uint8Array) => Uint8Array;
      };
    }
  ).crypto;

  if (typeof cryptoObject?.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }

  if (typeof cryptoObject?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObject.getRandomValues(bytes);
    const sixth = bytes[6];
    const eighth = bytes[8];
    if (sixth !== undefined) {
      bytes[6] = (sixth & 0x0f) | 0x40;
    }
    if (eighth !== undefined) {
      bytes[8] = (eighth & 0x3f) | 0x80;
    }
    let hex = "";
    for (const byte of bytes) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20, 32),
    ].join("-");
  }

  throw new Error(
    "createConsoleController requires a secure random source (crypto.randomUUID or crypto.getRandomValues).",
  );
}

function sanitizeMessage(value: string, token: string | null): string {
  let text = value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (token !== null && token.length > 0) {
    text = text.split(token).join("[redacted]");
  }
  if (text.length === 0) {
    return "请求未能完成。";
  }
  if (text.length > MAX_ISSUE_MESSAGE_LENGTH) {
    return `${text.slice(0, MAX_ISSUE_MESSAGE_LENGTH)}…`;
  }
  return text;
}

function localIssue(code: string, message: string): ConsoleIssue {
  return {
    code,
    message,
    status: null,
    requestId: null,
    expectedRevision: null,
    actualRevision: null,
  };
}

/**
 * Rebuilds the SDK error from a raw response.
 *
 * The SDK only exports `PmApiError` and its constructor, not the parser, so the
 * Console repeats the same `{ error: { code, message } }` extraction. The raw
 * body is never interpolated: an unparsable or unrecognized envelope becomes a
 * generic code, exactly like the SDK does.
 */
const INVALID_RESPONSE_CODE = "INVALID_RESPONSE";

function apiErrorFromResponse(status: number, text: string): PmApiError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new PmApiError({
      status,
      code: INVALID_RESPONSE_CODE,
      message: agentAuthorizeErrorMessage(status, null, null),
    });
  }
  const envelope =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)["error"]
      : undefined;
  if (typeof envelope !== "object" || envelope === null) {
    return new PmApiError({
      status,
      code: INVALID_RESPONSE_CODE,
      message: agentAuthorizeErrorMessage(status, null, null),
    });
  }
  const record = envelope as Record<string, unknown>;
  const code =
    typeof record["code"] === "string" && record["code"].length > 0
      ? record["code"]
      : INVALID_RESPONSE_CODE;
  return new PmApiError({
    status,
    code,
    message:
      typeof record["message"] === "string" && record["message"].length > 0
        ? record["message"]
        : agentAuthorizeErrorMessage(status, code, null),
    requestId:
      typeof record["requestId"] === "string" ? record["requestId"] : null,
    retryable: record["retryable"] === true,
  });
}

function emptyToNull(value: string): string | null {
  return value.trim().length === 0 ? null : value;
}

function splitNonEmptyLines(value: string): string[] {
  return value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
        ? 29
        : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/**
 * Converts an HTML `date` input value (`YYYY-MM-DD`) into an explicit UTC
 * midnight ISO timestamp. HTML date inputs have no timezone, so UTC midnight is
 * the only lossless normalization. Invalid calendar dates are rejected locally
 * instead of being normalized by `Date`.
 */
function dateInputToUtcIso(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const match = DATE_INPUT_PATTERN.exec(trimmed);
  if (match === null) {
    throw new InputError(
      "INVALID_DATE",
      "目标日期必须使用 YYYY-MM-DD 格式。",
    );
  }
  const yearText = match[1];
  const monthText = match[2];
  const dayText = match[3];
  if (
    yearText === undefined ||
    monthText === undefined ||
    dayText === undefined
  ) {
    throw new InputError(
      "INVALID_DATE",
      "目标日期必须使用 YYYY-MM-DD 格式。",
    );
  }
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    throw new InputError("INVALID_DATE", "目标日期不是有效日期。");
  }
  return `${yearText}-${monthText}-${dayText}T00:00:00.000Z`;
}

function draftKindForDialog(dialog: ConsoleDialog): DraftKind | null {
  if (dialog === null) {
    return null;
  }
  switch (dialog.type) {
    case "brief-create":
      return "brief";
    case "item-create":
      return "item";
    case "milestone-create":
      return "milestone";
    case "milestone-cancel":
      return null;
    case "release-prepare":
      return "release";
    case "release-publish":
      return "releasePublish";
    case "release-discard":
      return null;
    case "item-complete":
      return "completion";
    case "item-block":
      return "block";
  }
}

/**
 * Deep copies a draft for the active-dialog baseline. The baseline is what
 * "clean" means: a fresh dialog (including the release dialog's generated
 * default partition) is clean, while any later user edit makes it dirty.
 */
function cloneDraftForBaseline(
  kind: DraftKind,
  draft: ConsoleDrafts[DraftKind],
): ConsoleDrafts[DraftKind] {
  if (kind === "release") {
    const release = draft as ReleaseDraft;
    const briefDecisions = Object.create(null) as Record<
      string,
      ReleaseItemDecision
    >;
    for (const [itemId, decision] of Object.entries(release.briefDecisions)) {
      briefDecisions[itemId] = { ...decision };
    }
    return { ...release, briefDecisions };
  }
  return { ...draft };
}

function draftsEqual(
  kind: DraftKind,
  left: ConsoleDrafts[DraftKind],
  right: ConsoleDrafts[DraftKind],
): boolean {
  switch (kind) {
    case "brief": {
      const current = left as BriefDraft;
      const baseline = right as BriefDraft;
      return (
        current.id === baseline.id &&
        current.title === baseline.title &&
        current.statement === baseline.statement &&
        current.summary === baseline.summary
      );
    }
    case "item": {
      const current = left as ItemDraft;
      const baseline = right as ItemDraft;
      return (
        current.id === baseline.id &&
        current.title === baseline.title &&
        current.kind === baseline.kind &&
        current.priority === baseline.priority &&
        current.objective === baseline.objective &&
        current.acceptanceText === baseline.acceptanceText
      );
    }
    case "milestone": {
      const current = left as MilestoneDraft;
      const baseline = right as MilestoneDraft;
      return (
        current.id === baseline.id &&
        current.name === baseline.name &&
        current.objective === baseline.objective &&
        current.targetDate === baseline.targetDate
      );
    }
    case "release": {
      const current = left as ReleaseDraft;
      const baseline = right as ReleaseDraft;
      if (
        current.id !== baseline.id ||
        current.milestoneId !== baseline.milestoneId ||
        current.version !== baseline.version ||
        current.tag !== baseline.tag ||
        current.notes !== baseline.notes
      ) {
        return false;
      }
      const currentKeys = Object.keys(current.briefDecisions);
      const baselineKeys = Object.keys(baseline.briefDecisions);
      if (currentKeys.length !== baselineKeys.length) {
        return false;
      }
      for (const itemId of currentKeys) {
        if (
          !Object.prototype.hasOwnProperty.call(
            baseline.briefDecisions,
            itemId,
          )
        ) {
          return false;
        }
        const currentDecision = current.briefDecisions[itemId];
        const baselineDecision = baseline.briefDecisions[itemId];
        if (
          currentDecision === undefined ||
          baselineDecision === undefined ||
          currentDecision.disposition !== baselineDecision.disposition ||
          currentDecision.reason !== baselineDecision.reason
        ) {
          return false;
        }
      }
      return true;
    }
    case "releasePublish": {
      const current = left as ConsoleDrafts["releasePublish"];
      const baseline = right as ConsoleDrafts["releasePublish"];
      return (
        current.releaseId === baseline.releaseId &&
        current.confirmation === baseline.confirmation
      );
    }
    case "completion": {
      const current = left as CompletionDraft;
      const baseline = right as CompletionDraft;
      return (
        current.itemId === baseline.itemId &&
        current.resolution === baseline.resolution &&
        current.evidenceText === baseline.evidenceText &&
        current.duplicateOf === baseline.duplicateOf
      );
    }
    case "block": {
      const current = left as BlockDraft;
      const baseline = right as BlockDraft;
      return (
        current.itemId === baseline.itemId &&
        current.blocked === baseline.blocked &&
        current.reason === baseline.reason
      );
    }
  }
}

/** The browser's own `fetch`, whose first argument is a URL string. */
type NativeFetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Adapts one SDK request to the native `fetch(url, init)` signature.
 *
 * The SDK describes a call as a plain `{ method, url, headers, body,
 * credentials, redirect }` object. `fetch` accepts only a string, `URL` or
 * `Request` as its first argument, so handing it that object stringifies it to
 * `"[object Object]"`: the browser then requests `/[object Object]` instead of
 * the API path, and callers see a 404 for a route that exists.
 */
export function nativeFetchTransport(fetchFn: NativeFetch): SdkFetch {
  return (request) =>
    fetchFn(request.url, {
      method: request.method,
      headers: { ...request.headers },
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(request.credentials === undefined
        ? {}
        : { credentials: request.credentials }),
      redirect: request.redirect,
    });
}

/**
 * Creates the console controller. The returned object is the public internal
 * entry used by `mountConsole`.
 */
export function createConsoleController(
  options: ConsoleControllerOptions,
): ConsoleController {
  const idGenerator = options.idGenerator ?? defaultIdGenerator;
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl;
  const clientFactory = options.clientFactory;
  const windowRef = getBrowserWindow();
  const session = new ConsoleSession();
  const storage = new ConsoleStorage(options.storage);
  const listeners = new Set<(model: Readonly<ConsoleModel>) => void>();

  let client: PmClient | null = null;
  let destroyed = false;
  let loadGeneration = 0;
  let connectionAttempt = 0;
  let loadingProjectId: string | null = null;
  const pendingIntents = new Map<string, PendingIntent>();
  let retryIntent: RetryIntent | null = null;
  let idempotencySequence = 0;
  let mutationOwner = 0;
  let dialogBaselineKind: DraftKind | null = null;
  let dialogBaseline: ConsoleDrafts[DraftKind] | null = null;
  /** Pending auto-dismiss timer for the current transient notice (I121). */
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;

  const initialRoute = parseConsoleRoute(readLocationHash(windowRef));

  function resolveInitialApiBaseUrl(): string {
    const configured = options.apiBaseUrl?.trim() ?? "";
    if (configured.length > 0) {
      return configured;
    }
    const stored = storage.getApiBaseUrl();
    if (stored !== null) {
      return stored;
    }
    return defaultOrigin(windowRef);
  }

  let model: ConsoleModel = {
    phase: "disconnected",
    apiBaseUrl: resolveInitialApiBaseUrl(),
    connected: false,
    connection: null,
    route: initialRoute,
    projectId: null,
    snapshot: null,
    ...emptyCollections(),
    manageAccess: "unknown",
    tenantAdmin: "unknown",
    principalOptions: [],
    capabilities: null,
    recentProjectIds: storage.getRecentProjectIds(),
    dialog: null,
    drafts: emptyDrafts(idGenerator),
    busy: null,
    issue: null,
    conflict: null,
    notice: null,
    retryAvailable: false,
  };

  function emptyCollections(): Pick<
    ConsoleModel,
    | "briefs"
    | "items"
    | "milestones"
    | "releases"
    | "decisions"
    | "activity"
    | "memberships"
    | "auditDetails"
    | "agents"
    | "issuedCredential"
    | "userCredentials"
    | "issuedUserCredential"
    | "agentGovernance"
  > {
    return {
      briefs: EMPTY_COLLECTION,
      items: EMPTY_COLLECTION,
      milestones: EMPTY_COLLECTION,
      releases: EMPTY_COLLECTION,
      decisions: EMPTY_COLLECTION,
      activity: EMPTY_COLLECTION,
      memberships: EMPTY_COLLECTION,
      auditDetails: {
        records: [],
        complete: true,
        nextCursor: null,
        status: "idle",
      },
      agents: { records: [], status: "idle" },
      issuedCredential: null,
      userCredentials: { records: [], status: "idle" },
      issuedUserCredential: null,
      agentGovernance: { policy: null, applications: [], status: "idle" },
    };
  }

  /**
   * Folds the membership read into the manage-access evidence.
   *
   * Evidence the server already gave (`granted` / `denied`) survives a refresh;
   * only a project change resets it, because a different project says nothing
   * about this caller's role there. A plain read failure never invents a
   * verdict — it is reported as `unavailable` so the view can say so.
   */
  function nextManageAccess(
    read: MembershipRead,
    projectChanged: boolean,
  ): ManageAccess {
    const current: ManageAccess = projectChanged ? "unknown" : model.manageAccess;
    const proven = current === "granted" || current === "denied";
    if (read === "forbidden") {
      return "denied";
    }
    if (read === "failed") {
      return proven ? current : "unavailable";
    }
    return proven ? current : "unknown";
  }

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener(model);
      } catch {
        // A broken subscriber must not corrupt controller state or other
        // subscribers. Views own their own rendering error boundaries.
      }
    }
  }

  function setModel(patch: Partial<ConsoleModel>): void {
    model = { ...model, ...patch };
    // Every notice write goes through `setModel`, so its lifetime is decided
    // here once instead of at each of the dozens of call sites (I121). A patch
    // that does not mention `notice` leaves the running clock alone.
    if ("notice" in patch) {
      scheduleNoticeExpiry(patch.notice ?? null);
    }
  }

  /**
   * Arms the auto-dismiss timer for a transient notice (I121).
   *
   * Only acknowledgements expire: conflicts and errors live in `conflict` /
   * `issue`, never in `notice`, so nothing that still needs a decision can be
   * swept away. The callback compares the notice it was armed for against the
   * live model, so a newer notice that replaced it is never cleared early.
   */
  function scheduleNoticeExpiry(notice: ConsoleNotice | null): void {
    cancelNoticeTimer();
    if (notice === null || destroyed) {
      return;
    }
    const timer = setTimeout(() => {
      noticeTimer = null;
      if (destroyed || model.notice !== notice) {
        return;
      }
      model = { ...model, notice: null };
      notify();
    }, NOTICE_AUTO_DISMISS_MS);
    noticeTimer = timer;
  }

  function cancelNoticeTimer(): void {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  }

  function toConsoleIssue(error: unknown): ConsoleIssue {
    if (error instanceof PmApiError) {
      return {
        code: error.code,
        message: sanitizeMessage(error.message, session.getToken()),
        status: error.status,
        requestId: error.requestId,
        expectedRevision: error.expectedRevision ?? null,
        actualRevision: error.actualRevision ?? null,
        ...(error.conflicts === undefined ? {} : { conflicts: error.conflicts }),
      };
    }
    return {
      code: "NETWORK_ERROR",
      message:
        "请求未能完成。请检查网络连接后重试。",
      status: null,
      requestId: null,
      expectedRevision: null,
      actualRevision: null,
    };
  }

  function isRevisionConflict(error: unknown): boolean {
    return error instanceof PmApiError && error.code === "REVISION_CONFLICT";
  }

  /**
   * An ambiguous result is one where the client cannot know whether the server
   * committed: a non-PmApiError transport failure, or an explicitly retryable
   * 5xx surfaced by the SDK. Only these keep the original key for replay.
   */
  function isAmbiguousFailure(error: unknown): boolean {
    if (!(error instanceof PmApiError)) {
      return true;
    }
    return error.retryable && error.status >= 500;
  }

  function showLocalIssue(code: string, message: string): void {
    if (destroyed) {
      return;
    }
    retryIntent = null;
    setModel({
      issue: localIssue(code, message),
      retryAvailable: false,
    });
    notify();
  }

  function failLocally(error: unknown): void {
    if (destroyed) {
      return;
    }
    const code = error instanceof InputError ? error.code : "INVALID_INPUT";
    const message =
      error instanceof InputError
        ? error.message
        : "无法准备表单。";
    retryIntent = null;
    setModel({
      issue: localIssue(code, message),
      retryAvailable: false,
    });
    notify();
  }

  function requireProjectContext(): ProjectContext | null {
    if (destroyed) {
      return null;
    }
    if (client === null || !model.connected || model.projectId === null) {
      showLocalIssue(
        "NOT_CONNECTED",
        "请先连接 API 并打开项目。",
      );
      return null;
    }
    return { client, projectId: model.projectId };
  }

  function requireRevision(): number | null {
    const snapshot = model.snapshot;
    if (snapshot === null || snapshot.project.id !== model.projectId) {
      showLocalIssue(
        "NO_REVISION",
        "项目修订不可用。请刷新后再提交。",
      );
      return null;
    }
    return snapshot.revision;
  }

  function freshDraft<K extends DraftKind>(kind: K): ConsoleDrafts[K] {
    return emptyDrafts(idGenerator)[kind];
  }

  function replaceDraft(drafts: MutableDrafts, kind: DraftKind): void {
    const generated = emptyDrafts(idGenerator);
    (drafts as unknown as Record<DraftKind, ConsoleDrafts[DraftKind]>)[kind] =
      generated[kind];
  }

  function discardDraft(kind: DraftKind): void {
    const drafts = { ...model.drafts } as MutableDrafts;
    replaceDraft(drafts, kind);
    const dialogKind = draftKindForDialog(model.dialog);
    if (dialogKind === kind) {
      clearDialogBaseline();
      setModel({ drafts, dialog: null });
    } else {
      setModel({ drafts });
    }
  }

  function clearDialogBaseline(): void {
    dialogBaselineKind = null;
    dialogBaseline = null;
  }

  function setDialogBaseline(
    kind: DraftKind,
    draft: ConsoleDrafts[DraftKind],
  ): void {
    dialogBaselineKind = kind;
    dialogBaseline = cloneDraftForBaseline(kind, draft);
  }

  /**
   * True only when the currently open drawer has a draft kind and its values
   * differ from the values captured by `openDialog`. Generated defaults (such
   * as a release dialog's initial include/exclude partition) are part of the
   * baseline and therefore do not count as an edit.
   */
  function isActiveDialogDirty(): boolean {
    const kind = draftKindForDialog(model.dialog);
    if (kind === null) {
      return false;
    }
    if (dialogBaseline === null || dialogBaselineKind !== kind) {
      // Fail closed: a drawer we cannot compare must not be discarded silently.
      return true;
    }
    return !draftsEqual(kind, model.drafts[kind], dialogBaseline);
  }

  function currentCanonicalHash(): string {
    return consoleHash(
      model.route.section,
      model.route.projectId,
      model.route.itemId,
      model.route.filter ?? null,
    );
  }

  function wouldLeaveProject(route: ConsoleRoute): boolean {
    if (model.projectId === null) {
      return false;
    }
    return route.projectId !== model.projectId;
  }

  /**
   * Blocks a project-level route change while the active drawer has unsaved
   * edits. The URL is restored to the current canonical route, and the model
   * keeps its route/dialog/drafts untouched. Merely switching sections inside
   * the same project is not a leave and is never blocked.
   */
  function blockDirtyProjectLeave(route: ConsoleRoute): boolean {
    if (!wouldLeaveProject(route) || !isActiveDialogDirty()) {
      return false;
    }
    restoreLocationHash(windowRef, currentCanonicalHash());
    setModel({
      issue: localIssue(
        "UNSAVED_DRAFT",
        "草稿有未保存的更改。离开该项目前，请先在抽屉中取消。",
      ),
    });
    notify();
    return true;
  }

  function invalidatePendingIntents(): void {
    pendingIntents.clear();
    retryIntent = null;
    if (model.retryAvailable) {
      setModel({ retryAvailable: false });
    }
  }

  function keyFor(actionId: string, fingerprint: string): string {
    const existing = pendingIntents.get(actionId);
    if (existing !== undefined && existing.fingerprint === fingerprint) {
      return existing.key;
    }
    idempotencySequence += 1;
    const stamp = now().getTime().toString(36);
    const key = `idem_${stamp}_${idempotencySequence.toString(36)}_${idGenerator()}`;
    pendingIntents.set(actionId, { key, fingerprint });
    return key;
  }

  function isAttemptCurrent(owner: number): boolean {
    return !destroyed && mutationOwner === owner;
  }

  /**
   * Releases the active write lock and invalidates any in-flight completion.
   * It deliberately increments `mutationOwner` even when no write is running,
   * so a very late response can never clear a newer lock that reuses the same
   * user-visible busy label.
   */
  function invalidateMutation(): void {
    mutationOwner += 1;
    retryIntent = null;
    pendingIntents.clear();
    if (model.busy !== null || model.retryAvailable) {
      setModel({ busy: null, retryAvailable: false });
    }
  }

  function acquireMutationOwner(
    label: string,
    clearRetry: boolean,
  ): number | null {
    if (destroyed || model.busy !== null) {
      return null;
    }
    mutationOwner += 1;
    if (clearRetry) {
      retryIntent = null;
    }
    setModel({
      busy: label,
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    return mutationOwner;
  }

  function beginMutation(
    actionId: string,
    fingerprint: string,
    label: string,
  ): { readonly key: string; readonly owner: number } | null {
    if (destroyed || model.busy !== null) {
      return null;
    }
    // Generate the idempotency key before entering the busy state so a failing
    // injected ID source cannot leave the controller locked.
    let key: string;
    try {
      key = keyFor(actionId, fingerprint);
    } catch (error) {
      failLocally(error);
      return null;
    }
    const owner = acquireMutationOwner(label, true);
    if (owner === null) {
      return null;
    }
    return { key, owner };
  }

  function createClient(baseUrl: string): PmClient {
    const clientOptions: PmClientOptions = {
      baseUrl,
      tokenProvider: () => session.getToken(),
      // Same-origin requests carry the HttpOnly cookie; cross-origin requests
      // never do, so the Bearer fallback stays authoritative there.
      credentials: "same-origin",
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    };
    const factory = clientFactory ?? createPmClient;
    return factory(clientOptions);
  }

  // ---- Browser agent authorization (browser authorization) ---------------------------

  /**
   * The page is served by the PM server itself, so the authorization calls go
   * to the page origin (or the configured API address) with the same-origin
   * `cs_` cookie the login gate establishes. `POST` here is a Console write, so
   * it always carries `X-PM-Console: 1` and the JSON content type.
   */
  function agentAuthorizeEndpoint(): string {
    const configured = options.apiBaseUrl?.trim() ?? "";
    if (configured.length > 0) {
      return configured.replace(/\/+$/u, "");
    }
    return defaultOrigin(windowRef);
  }

  function transport(): SdkFetch {
    if (fetchImpl !== undefined) {
      return fetchImpl;
    }
    // The page's own fetch takes a URL string, so the SDK request is adapted
    // rather than handed over as-is (see `nativeFetchTransport`).
    const globalFetch = (globalThis as unknown as {
      readonly fetch?: NativeFetch;
    }).fetch;
    if (typeof globalFetch !== "function") {
      throw new Error("The Console requires fetch to reach the PM server.");
    }
    return nativeFetchTransport(globalFetch);
  }

  function agentAuthorizeFailure(error: unknown): {
    readonly kind: "session-expired" | "error";
    readonly message: string;
  } {
    if (error instanceof PmApiError) {
      return {
        kind: error.status === 401 ? "session-expired" : "error",
        message: agentAuthorizeErrorMessage(
          error.status,
          error.code,
          sanitizeMessage(error.message, session.getToken()),
        ),
      };
    }
    return {
      kind: "error",
      message: agentAuthorizeErrorMessage(null, null, null),
    };
  }

  async function postConsoleJson(
    path: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const base = agentAuthorizeEndpoint();
    if (base.length === 0) {
      throw new Error("The Console has no service origin to authorize against.");
    }
    const request: SdkRequest = {
      method: "POST",
      url: `${base}${path}`,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-PM-Console": "1",
      },
      body: JSON.stringify(body),
      credentials: "same-origin",
      redirect: "error",
    };
    const fetchFn = transport();
    let response: Awaited<ReturnType<SdkFetch>>;
    try {
      response = await fetchFn(request);
    } catch {
      throw new Error(agentAuthorizeErrorMessage(null, null, null));
    }
    const text = await response.text();
    if (response.status < 200 || response.status >= 300) {
      throw apiErrorFromResponse(response.status, text);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw apiErrorFromResponse(response.status, text);
    }
  }

  function defaultAgentAuthorizePort(): AgentAuthorizePort {
    return {
      loadContext: async (request) => {
        try {
          const body = await postConsoleJson(
            "/v1/agent-authorizations/context",
            contextBody(request),
          );
          const context = decodeContext(body);
          if (context === null) {
            return {
              kind: "error",
              message: "服务端返回的授权上下文无法解析。",
            };
          }
          return { kind: "context", context };
        } catch (error) {
          return agentAuthorizeFailure(error);
        }
      },
      authorize: async (input) => {
        try {
          const body = await postConsoleJson(
            "/v1/agent-authorizations",
            authorizeBody(input.request, {
              projectId: input.projectId,
              agentId: input.agentId,
            }),
          );
          const grant = decodeGrant(body);
          if (grant === null) {
            return {
              kind: "error",
              message: "服务端没有返回可用的授权码，请重试。",
            };
          }
          return { kind: "grant", grant };
        } catch (error) {
          return agentAuthorizeFailure(error);
        }
      },
      /**
       * browser authorization offers `POST /v1/projects/:projectId/memberships` for the
       * "join my own agent" shortcut. The browser cannot supply the required
       * `expectedRevision` without first loading the project (which this page
       * deliberately does not do), so the shortcut is not offered here and the
       * page says so: the membership is managed in 设置 → 项目成员.
       */
      joinProject: () =>
        Promise.resolve({
          ok: false as const,
          message:
            "请在控制台「设置 → 项目成员」把你的 Agent 以「代理」角色加入该项目，再回到本页继续授权。",
        }),
    };
  }

  const agentAuthorizePort: AgentAuthorizePort =
    options.agentAuthorizePort ?? defaultAgentAuthorizePort();

  async function loadAgentAuthorizeContext(
    request: AgentAuthorizeRequest,
  ): Promise<AgentAuthorizeContextResult> {
    if (destroyed) {
      return { kind: "error", message: "控制台已关闭。" };
    }
    const result = await agentAuthorizePort.loadContext(request);
    if (destroyed) {
      return { kind: "error", message: "控制台已关闭。" };
    }
    if (result.kind === "context" && request.projectId !== null) {
      // A deep-linked project can be outside the caller's visible list only
      // when the link is stale; naming it keeps the selector honest instead of
      // showing an empty box for the project the user just asked about.
      const known = result.context.projects.some(
        (project) => project.id === request.projectId,
      );
      if (!known) {
        return {
          kind: "context",
          context: {
            ...result.context,
            projects: [
              {
                id: request.projectId,
                name: request.projectId,
                role: "",
              },
              ...result.context.projects,
            ],
          },
        };
      }
    }
    return result;
  }

  async function authorizeAgent(input: {
    readonly request: AgentAuthorizeRequest;
    readonly projectId: string;
    readonly agentId: string;
  }): Promise<AgentAuthorizeGrantResult> {
    if (destroyed) {
      return { kind: "error", message: "控制台已关闭。" };
    }
    return agentAuthorizePort.authorize(input);
  }

  async function joinProjectWithAgent(input: {
    readonly projectId: string;
    readonly agentId: string;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
    if (destroyed) {
      return { ok: false, message: "控制台已关闭。" };
    }
    return agentAuthorizePort.joinProject(input);
  }

  async function loadProject(
    projectId: string,
    settings: {
      readonly projectChanged: boolean;
      readonly clearConflictOnSuccess?: boolean;
    },
  ): Promise<void> {
    if (destroyed) {
      return;
    }
    loadGeneration += 1;
    const generation = loadGeneration;
    loadingProjectId = projectId;
    const isCurrent = (): boolean =>
      !destroyed && generation === loadGeneration;

    if (settings.projectChanged) {
      invalidateMutation();
      clearDialogBaseline();
      setModel({
        snapshot: null,
        ...emptyCollections(),
        manageAccess: "unknown",
        capabilities: null,
        dialog: null,
        drafts: emptyDrafts(idGenerator),
        conflict: null,
        retryAvailable: false,
      });
    }

    setModel({
      phase: "loading",
      projectId,
      issue: null,
    });
    notify();

    if (client === null) {
      loadingProjectId = null;
      setModel({
        phase: "error",
        issue: localIssue(
          "NOT_CONNECTED",
          "请先连接 API 再加载项目。",
        ),
      });
      notify();
      return;
    }

    try {
      const data = await loadProjectData(
        client,
        projectId,
        isCurrent,
      );
      if (!isCurrent()) {
        return;
      }
      const recentProjectIds = storage.rememberProject(projectId);
      setModel({
        phase: "ready",
        connected: true,
        projectId,
        snapshot: data.snapshot,
        briefs: data.briefs,
        items: data.items,
        milestones: data.milestones,
        releases: data.releases,
        decisions: data.decisions,
        activity: data.activity,
        memberships: data.memberships,
        manageAccess: nextManageAccess(
          data.membershipRead,
          settings.projectChanged,
        ),
        capabilities: data.capabilities,
        recentProjectIds,
        issue: null,
        conflict: settings.clearConflictOnSuccess === true ? null : model.conflict,
      });
      loadingProjectId = null;
      notify();
    } catch (error) {
      if (!isCurrent() || error instanceof StaleProjectLoad) {
        return;
      }
      loadingProjectId = null;
      const hasAuthoritativeData =
        model.snapshot !== null && model.projectId === projectId;
      setModel({
        phase: hasAuthoritativeData ? "ready" : "error",
        issue: toConsoleIssue(error),
      });
      notify();
    }
  }

  async function openProject(projectId: string): Promise<void> {
    if (destroyed) {
      return;
    }
    const normalized = projectId.trim();
    if (normalized.length === 0) {
      showLocalIssue("INVALID_INPUT", "项目 ID 为必填项。");
      return;
    }
    const targetRoute: ConsoleRoute = {
      section: "overview",
      projectId: normalized,
      itemId: null,
    };
    if (blockDirtyProjectLeave(targetRoute)) {
      return;
    }
    setModel({ route: targetRoute });
    writeLocationHash(
      windowRef,
      consoleHash("overview", normalized),
    );
    if (client === null || !model.connected) {
      showLocalIssue(
        "NOT_CONNECTED",
        "请先连接 API 再打开项目。",
      );
      return;
    }
    await loadProject(normalized, {
      projectChanged: model.projectId !== normalized,
      clearConflictOnSuccess: true,
    });
  }

  function connectIssue(
    error: unknown,
    mode: "pairing" | "token" | "login" | "invitation",
  ): ConsoleIssue {
    if (error instanceof PmApiError) {
      if (error.status === 401) {
        return localIssue(
          "UNAUTHORIZED",
          mode === "pairing"
            ? "配对码无效、已过期或已被使用。请在终端重新生成。"
            : mode === "login"
              ? "账号或口令不正确，或账号已被停用。"
              : mode === "invitation"
                ? "邀请码无效、已过期或已被使用，请向管理员重新索取。"
                : "访问令牌无效或已过期。请确认令牌与本服务匹配。",
        );
      }
      if (error.status === 404) {
        return localIssue(
          "NOT_PM_SERVICE",
          "该地址不是 PM Platform 服务，或服务版本过旧。",
        );
      }
      if (error.status === 429) {
        return localIssue(
          "RATE_LIMITED",
          "尝试过于频繁，请等待一分钟后再试。",
        );
      }
      return {
        ...toConsoleIssue(error),
        message: sanitizeMessage(error.message, session.getToken()),
      };
    }
    return localIssue(
      "UNREACHABLE",
      "无法访问该地址，请确认服务已启动且地址正确。",
    );
  }

  async function connect(input: ConnectInput): Promise<void> {
    if (destroyed) {
      return;
    }
    const normalizedBaseUrl =
      input.apiBaseUrl.trim().length > 0
        ? input.apiBaseUrl.trim()
        : model.apiBaseUrl;
    const token = input.token?.trim() ?? "";
    const pairingCode = input.pairingCode?.trim() ?? "";
    const invitationCode = input.invitationCode?.trim() ?? "";
    const loginName = input.loginName?.trim() ?? "";
    const password = input.password ?? "";
    const rememberDevice = input.rememberDevice === true;
    const usesInvitation = invitationCode.length > 0;
    const usesLogin = !usesInvitation && (loginName.length > 0 || password.length > 0);
    if (
      (token.length === 0 &&
        pairingCode.length === 0 &&
        !usesInvitation &&
        !usesLogin) ||
      (usesLogin && (loginName.length === 0 || password.length === 0)) ||
      (usesInvitation && password.length === 0)
    ) {
      showLocalIssue(
        "INVALID_INPUT",
        usesInvitation
          ? "请输入邀请码和要设置的口令。"
          : "请输入账号口令、邀请码、配对码或访问令牌。",
      );
      return;
    }
    loadGeneration += 1;
    connectionAttempt += 1;
    loadingProjectId = null;
    client = null;
    session.clear();
    invalidateMutation();
    clearDialogBaseline();

    setModel({
      apiBaseUrl: normalizedBaseUrl,
      phase: "connecting",
      connected: false,
      connection: null,
      projectId: null,
      snapshot: null,
      ...emptyCollections(),
      manageAccess: "unknown",
      tenantAdmin: "unknown",
      principalOptions: [],
      capabilities: null,
      dialog: null,
      drafts: emptyDrafts(idGenerator),
      busy: null,
      issue: null,
      conflict: null,
      notice: null,
      retryAvailable: false,
    });
    notify();

    let created: PmClient;
    try {
      created = createClient(normalizedBaseUrl);
    } catch {
      session.clear();
      setModel({
        phase: "error",
        connected: false,
        issue: localIssue(
          "CLIENT_INIT_FAILED",
          "无法创建 API 客户端。请检查 API 基础地址。",
        ),
      });
      notify();
      return;
    }

    const sameOrigin = isSameOrigin(normalizedBaseUrl, windowRef);
    let connection: ConsoleConnection;
    try {
      if (pairingCode.length > 0) {
        const exchanged = await created.exchangePairing({
          code: pairingCode,
          rememberDevice,
        });
        // Same-origin exchanges leave the HttpOnly cookie in charge; the token
        // is kept in memory only for the cross-origin Bearer fallback.
        if (!sameOrigin) {
          session.setToken(exchanged.sessionToken);
        }
        connection = {
          kind: "console-session",
          displayName: exchanged.principal.displayName,
          sessionExpiresAt: exchanged.expiresAt,
          projects: exchanged.projects,
        };
      } else if (usesInvitation) {
        const exchanged = await created.exchangeInvitation({
          code: invitationCode,
          password,
          rememberDevice,
        });
        if (!sameOrigin) {
          session.setToken(exchanged.sessionToken);
        }
        connection = {
          kind: "console-session",
          displayName: exchanged.principal.displayName,
          sessionExpiresAt: exchanged.expiresAt,
          projects: exchanged.projects,
        };
      } else if (usesLogin) {
        const exchanged = await created.login({
          loginName,
          password,
          rememberDevice,
        });
        if (!sameOrigin) {
          session.setToken(exchanged.sessionToken);
        }
        connection = {
          kind: "console-session",
          displayName: exchanged.principal.displayName,
          sessionExpiresAt: exchanged.expiresAt,
          projects: exchanged.projects,
        };
      } else if (sameOrigin) {
        session.setToken(token);
        const exchanged = await created.createConsoleSession({ rememberDevice });
        // The long-lived owner/workspace token lived for exactly one request.
        session.clear();
        connection = {
          kind: "console-session",
          displayName: exchanged.principal.displayName,
          sessionExpiresAt: exchanged.expiresAt,
          projects: exchanged.projects,
        };
      } else {
        session.setToken(token);
        const snapshot = await created.getConsoleSession();
        connection = {
          kind: snapshot.session.kind,
          displayName: snapshot.principal.displayName,
          sessionExpiresAt: snapshot.session.expiresAt,
          projects: snapshot.projects,
        };
      }
    } catch (error) {
      session.clear();
      setModel({
        phase: "error",
        connected: false,
        connection: null,
        issue: connectIssue(
          error,
          pairingCode.length > 0
            ? "pairing"
            : usesInvitation
              ? "invitation"
              : usesLogin
                ? "login"
                : "token",
        ),
      });
      notify();
      return;
    }

    client = created;
    storage.setApiBaseUrl(normalizedBaseUrl);
    setModel({ connected: true, phase: "ready", connection });
    void probeTenantAdmin();

    const projectId = model.route.projectId;
    if (projectId !== null) {
      await loadProject(projectId, {
        projectChanged: true,
        clearConflictOnSuccess: true,
      });
    } else {
      notify();
    }
  }

  /**
   * Startup recovery: a same-origin cookie silently reconnects. Failures
   * (401, wrong origin, API offline) leave the connect page untouched.
   */
  async function restoreSession(): Promise<void> {
    if (
      destroyed ||
      client !== null ||
      model.connected ||
      model.phase === "connecting"
    ) {
      return;
    }
    if (windowRef === null) {
      return;
    }
    // An injected client factory is a deterministic test seam; startup restore
    // only probes the real transport (or its injected fetch).
    if (clientFactory !== undefined) {
      return;
    }
    const baseUrl = model.apiBaseUrl.trim();
    if (baseUrl.length === 0) {
      return;
    }
    const attempt = ++connectionAttempt;
    let created: PmClient;
    try {
      created = createClient(baseUrl);
    } catch {
      return;
    }
    try {
      const snapshot = await created.getConsoleSession();
      if (
        destroyed ||
        attempt !== connectionAttempt ||
        client !== null ||
        model.connected
      ) {
        return;
      }
      client = created;
      session.clear();
      setModel({
        connected: true,
        phase: "ready",
        connection: {
          kind: snapshot.session.kind,
          displayName: snapshot.principal.displayName,
          sessionExpiresAt: snapshot.session.expiresAt,
          projects: snapshot.projects,
        },
      });
      void probeTenantAdmin();
      const projectId = model.route.projectId;
      if (projectId !== null) {
        await loadProject(projectId, {
          projectChanged: true,
          clearConflictOnSuccess: true,
        });
      } else {
        notify();
      }
    } catch {
      // No cookie or no reachable same-origin API: stay on the connect page.
    }
  }

  let probingTenantAdmin = false;

  /**
   * Tenant administration is a separate permission domain from project
   * management. Only a successful principal list (or an explicit 403) moves the
   * state; the hidden nav entry is UX, not authorization.
   */
  async function probeTenantAdmin(): Promise<void> {
    if (
      destroyed ||
      probingTenantAdmin ||
      client === null ||
      !model.connected ||
      model.tenantAdmin !== "unknown"
    ) {
      return;
    }
    probingTenantAdmin = true;
    const activeClient = client;
    try {
      const directory = await activeClient.listPrincipals({ limit: 100 });
      if (!destroyed && client === activeClient) {
        setModel({
          tenantAdmin: "granted",
          principalOptions: directory.principals,
        });
        notify();
      }
    } catch (error) {
      if (
        !destroyed &&
        client === activeClient &&
        error instanceof PmApiError &&
        error.status === 403
      ) {
        setModel({ tenantAdmin: "denied", principalOptions: [] });
        notify();
      }
    } finally {
      probingTenantAdmin = false;
    }
  }

  function disconnect(): void {
    if (destroyed) {
      return;
    }
    const activeClient = client;
    if (activeClient !== null) {
      try {
        void activeClient.logoutConsoleSession().catch(() => {
          // Best effort: local state is cleared even when the API is offline.
        });
      } catch {
        // A minimal injected client may not implement logout; proceed locally.
      }
    }
    connectionAttempt += 1;
    loadGeneration += 1;
    loadingProjectId = null;
    client = null;
    session.clear();
    invalidateMutation();
    clearDialogBaseline();
    setModel({
      phase: "disconnected",
      connected: false,
      connection: null,
      route: WELCOME_ROUTE,
      projectId: null,
      snapshot: null,
      ...emptyCollections(),
      manageAccess: "unknown",
      tenantAdmin: "unknown",
      principalOptions: [],
      capabilities: null,
      dialog: null,
      drafts: emptyDrafts(idGenerator),
      busy: null,
      issue: null,
      conflict: null,
      notice: null,
      retryAvailable: false,
    });
    writeLocationHash(windowRef, "#/welcome");
    notify();
  }

  async function refresh(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const projectId = model.projectId;
    if (client === null || !model.connected || projectId === null) {
      showLocalIssue(
        "NOT_CONNECTED",
        "请先连接 API 并打开项目。",
      );
      return;
    }
    await loadProject(projectId, {
      projectChanged: false,
      clearConflictOnSuccess: true,
    });
  }

  /**
   * Re-reads the authoritative project without closing the open drawer or
   * touching any draft. Pending mutation keys are discarded first, so the next
   * submit after a conflict uses a fresh idempotency key and the new revision.
   */
  async function refreshKeepDraft(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const projectId = model.projectId;
    if (client === null || !model.connected || projectId === null) {
      showLocalIssue(
        "NOT_CONNECTED",
        "请先连接 API 并打开项目。",
      );
      return;
    }
    pendingIntents.clear();
    retryIntent = null;
    setModel({ retryAvailable: false });
    await loadProject(projectId, {
      projectChanged: false,
      clearConflictOnSuccess: true,
    });
  }

  function applyRoute(route: ConsoleRoute): void {
    if (destroyed) {
      return;
    }
    if (blockDirtyProjectLeave(route)) {
      return;
    }
    const changed = !sameConsoleRoute(model.route, route);
    const previousProject = model.projectId;
    setModel({ route });
    // The issued token is a one-time secret; leaving the page clears it.
    if (route.section !== "agents" && model.issuedCredential !== null) {
      setModel({ issuedCredential: null });
    }
    if (route.section !== "agents" && model.issuedUserCredential !== null) {
      setModel({ issuedUserCredential: null });
    }

    if (route.projectId === null) {
      const hadProject = previousProject !== null || model.snapshot !== null;
      if (hadProject || model.dialog !== null) {
        loadGeneration += 1;
        loadingProjectId = null;
        invalidateMutation();
        clearDialogBaseline();
        setModel({
          projectId: null,
          snapshot: null,
          ...emptyCollections(),
          manageAccess: "unknown",
          capabilities: null,
          dialog: null,
          drafts: emptyDrafts(idGenerator),
          busy: null,
          issue: null,
          conflict: null,
          notice: null,
          retryAvailable: false,
          phase: model.connected ? "ready" : "disconnected",
        });
      }
      notify();
      return;
    }

    if (client === null || !model.connected) {
      if (changed) {
        notify();
      }
      return;
    }

    const needsLoad =
      previousProject !== route.projectId ||
      (model.snapshot === null && loadingProjectId !== route.projectId);
    if (needsLoad) {
      void loadProject(route.projectId, {
        projectChanged: previousProject !== route.projectId,
        clearConflictOnSuccess: previousProject !== route.projectId,
      });
      return;
    }
    if (changed) {
      notify();
    }
  }

  function navigate(hash: string): void {
    if (destroyed) {
      return;
    }
    const route = parseConsoleRoute(hash);
    if (blockDirtyProjectLeave(route)) {
      return;
    }
    writeLocationHash(
      windowRef,
      route.section === "admin" && route.adminSection !== null && route.adminSection !== undefined
        ? adminHash(route.adminSection)
        : consoleHash(route.section, route.projectId, route.itemId, route.filter ?? null),
    );
    applyRoute(route);
  }

  function openDialog(dialog: Exclude<ConsoleDialog, null>): void {
    if (destroyed) {
      return;
    }
    const drafts = { ...model.drafts } as MutableDrafts;
    switch (dialog.type) {
      case "brief-create": {
        drafts.brief = freshDraft("brief");
        break;
      }
      case "item-create": {
        drafts.item = freshDraft("item");
        break;
      }
      case "milestone-create": {
        drafts.milestone = freshDraft("milestone");
        break;
      }
      case "release-prepare": {
        const requested = dialog.milestoneId?.trim() ?? "";
        const loadedMilestones = model.milestones.records.map(
          (record) => record.data,
        );
        // A milestone carries at most one release slice. Exclusion only runs
        // against a complete release snapshot; an incomplete one is refused by
        // the submit guard instead of silently guessing what exists.
        const releasedMilestoneIds = new Set(
          model.releases.records
            .map((record) => record.data)
            .filter((release) => release.status !== "discarded")
            .map((release) => release.milestoneId),
        );
        const eligibleMilestones = model.releases.complete
          ? loadedMilestones.filter(
              (milestone) =>
                milestone.status === "open" &&
                !releasedMilestoneIds.has(milestone.id),
            )
          : loadedMilestones.filter(
              (milestone) => milestone.status === "open",
            );
        const requestedMilestone = eligibleMilestones.find(
          (milestone) => milestone.id === requested,
        );
        const fallbackMilestone = eligibleMilestones[0];
        // The drawer shows an eligible open milestone by default. Persist that
        // choice in the draft so submitting without touching the selector still
        // has an explicit target; a requested milestone that already has a
        // release falls back to the first eligible one.
        const milestoneId =
          requestedMilestone?.id ?? fallbackMilestone?.id ?? "";
        drafts.release = {
          ...freshDraft("release"),
          milestoneId,
          briefDecisions: buildReleaseDecisions(milestoneId),
        };
        break;
      }
      case "release-publish": {
        drafts.releasePublish = {
          ...freshDraft("releasePublish"),
          releaseId: dialog.releaseId,
        };
        break;
      }
      case "release-discard": {
        break;
      }
      case "item-complete": {
        drafts.completion = {
          ...freshDraft("completion"),
          itemId: dialog.itemId,
        };
        break;
      }
      case "item-block": {
        drafts.block = {
          ...freshDraft("block"),
          itemId: dialog.itemId,
          blocked: dialog.blocked,
        };
        break;
      }
    }

    pendingIntents.clear();
    retryIntent = null;
    const activeKind = draftKindForDialog(dialog);
    if (activeKind === null) {
      clearDialogBaseline();
    } else {
      setDialogBaseline(activeKind, drafts[activeKind]);
    }
    setModel({
      dialog,
      drafts,
      issue: null,
      conflict: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
  }

  function closeDialog(): void {
    if (destroyed || model.dialog === null) {
      return;
    }
    const kind = draftKindForDialog(model.dialog);
    const drafts = { ...model.drafts } as MutableDrafts;
    if (kind !== null) {
      replaceDraft(drafts, kind);
    }
    clearDialogBaseline();
    pendingIntents.clear();
    retryIntent = null;
    setModel({
      dialog: null,
      drafts,
      issue: null,
      conflict: null,
      retryAvailable: false,
    });
    notify();
  }

  function buildReleaseDecisions(
    milestoneId: string,
  ): Readonly<Record<string, ReleaseItemDecision>> {
    const decisions = Object.create(null) as Record<
      string,
      ReleaseItemDecision
    >;
    if (milestoneId.length === 0) {
      return decisions;
    }
    const milestoneBriefs = model.briefs.records
      .map((record) => record.data)
      .filter((brief) => brief.milestoneId === milestoneId);
    for (const brief of milestoneBriefs) {
      const items = model.items.records
        .map((record) => record.data)
        .filter((item) => item.originBriefId === brief.id);
      decisions[brief.id] =
        items.length > 0 && items.every((item) => item.status === "done")
          ? { disposition: "include", reason: "" }
          : { disposition: "exclude", reason: "" };
    }
    return decisions;
  }

  function buildBriefInput(draft: BriefDraft): CaptureBriefInput {
    return {
      id: draft.id,
      title: draft.title,
      statement: draft.statement,
      summary: emptyToNull(draft.summary),
    };
  }

  function buildItemInput(draft: ItemDraft): CreateItemInput {
    const acceptance = splitNonEmptyLines(draft.acceptanceText).map(
      (description, index) => ({
        id: `${draft.id}_ac_${index + 1}`,
        description,
      }),
    );
    return {
      id: draft.id,
      title: draft.title,
      originBriefId: emptyToNull(draft.originBriefId),
      kind: draft.kind,
      priority: draft.priority,
      objective: emptyToNull(draft.objective),
      branch: emptyToNull(draft.branch),
      ...(acceptance.length > 0 ? { acceptance } : {}),
    };
  }

  /**
   * Read-set anchor for item writes. The version comes from the loaded item
   * record so the server can reject a write against a concurrently edited item
   * instead of silently overwriting it (entity-version).
   */
  function requireItemVersion(itemId: string): ApiEntityVersionRef {
    const record = model.items.records.find((entry) => entry.entityId === itemId);
    if (record === undefined) {
      throw new InputError("ITEM_NOT_LOADED", "工作项尚未加载完整，请刷新后重试。");
    }
    return { entityType: "item", entityId: itemId, version: record.version };
  }

  /** Read-set anchor for Brief timeline writes (B069); same rule as items. */
  function requireBriefVersion(briefId: string): ApiEntityVersionRef {
    const record = model.briefs.records.find((entry) => entry.entityId === briefId);
    if (record === undefined) {
      throw new InputError(
        "BRIEF_NOT_LOADED",
        "前置资产尚未加载完整，请刷新后重试。",
      );
    }
    return { entityType: "brief", entityId: briefId, version: record.version };
  }

  function buildMilestoneInput(draft: MilestoneDraft): CreateMilestoneInput {
    return {
      id: draft.id,
      name: draft.name,
      objective: emptyToNull(draft.objective),
      targetDate: dateInputToUtcIso(draft.targetDate),
    };
  }

  /**
   * Builds a record-decision command. The console only shapes the form: the
   * decision id, status and date are validated here so the user gets a local,
   * draft-preserving message instead of a server rejection, while Core remains
   * the authority for the transition rules themselves.
   */
  function buildDecisionInput(draft: DecisionDraft): RecordDecisionInput {
    const id = draft.id.trim();
    if (id.length === 0) {
      throw new InputError("DECISION_ID_REQUIRED", "决策 ID 为必填项。");
    }
    const title = draft.title.trim();
    if (title.length === 0) {
      throw new InputError("DECISION_TITLE_REQUIRED", "决策标题为必填项。");
    }
    const rationale = draft.rationale.trim();
    if (rationale.length === 0) {
      throw new InputError(
        "DECISION_RATIONALE_REQUIRED",
        "决策理由为必填项。",
      );
    }
    const decidedAt = dateInputToUtcIso(draft.decidedAt);
    if (decidedAt === null) {
      throw new InputError(
        "DECISION_DATE_REQUIRED",
        "决定时间为必填项，请使用 YYYY-MM-DD 格式。",
      );
    }
    return { id, title, rationale, decidedAt, status: draft.status };
  }

  /**
   * Builds a release prepare command only when the console can prove the
   * milestone item snapshot is complete and exactly partitioned. Core remains
   * the final authority for permissions, status rules and SemVer.
   */
  function buildReleaseInput(draft: ReleaseDraft): PrepareReleaseInput {
    if (!model.items.complete) {
      throw new InputError(
        "RELEASE_SNAPSHOT_INCOMPLETE",
        "工作项列表尚未完全加载。请刷新后再准备发布。",
      );
    }
    if (!model.briefs.complete) {
      throw new InputError(
        "RELEASE_SNAPSHOT_INCOMPLETE",
        "需求列表尚未完全加载。请刷新后再准备发布。",
      );
    }
    if (!model.milestones.complete) {
      throw new InputError(
        "RELEASE_SNAPSHOT_INCOMPLETE",
        "里程碑列表尚未完全加载。请刷新后再准备发布。",
      );
    }
    if (!model.releases.complete) {
      throw new InputError(
        "RELEASE_SNAPSHOT_INCOMPLETE",
        "发布列表尚未完全加载。请刷新后再准备发布。",
      );
    }

    const milestoneId = draft.milestoneId.trim();
    if (milestoneId.length === 0) {
      throw new InputError(
        "RELEASE_MILESTONE_REQUIRED",
        "准备发布前请先选择里程碑。",
      );
    }
    const milestoneExists = model.milestones.records.some(
      (record) => record.data.id === milestoneId,
    );
    if (!milestoneExists) {
      throw new InputError(
        "RELEASE_MILESTONE_MISSING",
        "所选里程碑不在已加载的项目中。请刷新后重试。",
      );
    }

    const version = draft.version.trim();
    const tag = draft.tag.trim();
    const effectiveTag = tag.length > 0 ? tag : `v${version}`;
    // One slice per milestone, one tag per project. The server enforces the
    // same rules; this guard only turns them into a local, draft-preserving
    // message before a round trip.
    for (const record of model.releases.records) {
      const release = record.data;
      if (release.milestoneId === milestoneId) {
        throw new InputError(
          "RELEASE_MILESTONE_HAS_RELEASE",
          `该里程碑已有发布切片 ${release.version}（${release.status === "published" ? "已发布" : "已准备"}）。每个里程碑只能有一个发布切片。`,
        );
      }
      if (release.tag === effectiveTag) {
        throw new InputError(
          "RELEASE_TAG_CONFLICT",
          `标签 ${effectiveTag} 已被发布 ${release.version} 使用，请换一个版本或标签。`,
        );
      }
    }

    const milestoneBriefs = model.briefs.records
      .map((record) => record.data)
      .filter((brief) => brief.milestoneId === milestoneId);
    const briefIds = new Set(milestoneBriefs.map((brief) => brief.id));
    const milestoneItems = model.items.records
      .map((record) => record.data)
      .filter(
        (item) =>
          item.originBriefId !== null && briefIds.has(item.originBriefId),
      );
    for (const decisionBriefId of Object.keys(draft.briefDecisions)) {
      if (!briefIds.has(decisionBriefId)) {
        throw new InputError(
          "RELEASE_PARTITION_INCOMPLETE",
          "发布的决策中包含不属于当前里程碑的需求。",
        );
      }
    }

    const includedBriefIds: string[] = [];
    const excludedBriefs: { briefId: string; reason: string }[] = [];
    for (const brief of milestoneBriefs) {
      const decision = Object.prototype.hasOwnProperty.call(
        draft.briefDecisions,
        brief.id,
      )
        ? draft.briefDecisions[brief.id]
        : undefined;
      if (decision === undefined) {
        throw new InputError(
          "RELEASE_PARTITION_INCOMPLETE",
          "当前里程碑中的每个需求都必须明确包含或排除。",
        );
      }
      const briefItems = milestoneItems.filter(
        (item) => item.originBriefId === brief.id,
      );
      if (briefItems.length === 0) {
        throw new InputError(
          "RELEASE_PARTITION_INCOMPLETE",
          `需求「${brief.title}」还没有工作项，不能进入发布。`,
        );
      }
      if (decision.disposition === "exclude") {
        const reason = decision.reason.trim();
        if (reason.length === 0) {
          throw new InputError(
            "RELEASE_EXCLUSION_REASON_REQUIRED",
            "被排除的需求需要填写非空原因。",
          );
        }
        excludedBriefs.push({ briefId: brief.id, reason });
        continue;
      }
      if (briefItems.some((item) => item.status !== "done")) {
        throw new InputError(
          "RELEASE_INCLUDED_ITEM_NOT_DONE",
          `需求「${brief.title}」下仍有未完成的工作项，不能包含进发布。`,
        );
      }
      includedBriefIds.push(brief.id);
    }

    const notes = draft.notes.trim().length === 0 ? null : draft.notes;
    return {
      id: draft.id,
      milestoneId,
      version,
      ...(tag.length > 0 ? { tag } : {}),
      notes,
      includedBriefIds,
      excludedBriefs,
    };
  }

  function buildCompletionInput(draft: CompletionDraft): {
    readonly completion: ItemCompletionInput;
  } {
    const duplicateOf = draft.duplicateOf.trim();
    return {
      completion: {
        resolution: draft.resolution,
        evidenceRefs: splitNonEmptyLines(draft.evidenceText),
        duplicateOf: duplicateOf.length > 0 ? duplicateOf : null,
      },
    };
  }

  async function completeWriteSuccess(
    request: WriteRequest,
    // The write result's `newRevision` is intentionally not read here: it is the
    // revision of this command (possibly a replay of an old one), not the
    // authoritative current project revision. A fresh getProject decides that.
    result: WriteResult,
  ): Promise<void> {
    void result;
    if (!isAttemptCurrent(request.owner)) {
      // A project change, reconnect, disconnect or destroy invalidated this
      // attempt. Its completion must not touch the model or clear a newer lock.
      return;
    }
    if (model.projectId !== request.projectId) {
      // Defensive: the owner is still ours, so only our own lock is released.
      setModel({ busy: null, retryAvailable: false });
      notify();
      return;
    }
    pendingIntents.delete(request.actionId);
    retryIntent = null;
    if (request.draftToClear !== null) {
      discardDraft(request.draftToClear);
    }
    setModel({
      conflict: null,
      notice: { tone: "success", message: request.successMessage },
      ...(request.provesManager === true ? { manageAccess: "granted" } : {}),
    });

    if (client !== null) {
      await loadProject(request.projectId, {
        projectChanged: false,
        clearConflictOnSuccess: true,
      });
    }
    if (!isAttemptCurrent(request.owner)) {
      return;
    }
    setModel({ busy: null });
    notify();
  }

  function handleWriteFailure(
    request: WriteRequest,
    error: unknown,
  ): void {
    if (!isAttemptCurrent(request.owner)) {
      return;
    }
    retryIntent = null;
    if (model.projectId !== request.projectId) {
      setModel({ busy: null, retryAvailable: false });
      notify();
      return;
    }
    const issue = toConsoleIssue(error);
    // A 403 on a membership command is the server telling us the caller is not
    // a manager. It is recorded as evidence for the navigation, never retried.
    const managerDenied = request.provesManager === true && issue.status === 403;
    if (isRevisionConflict(error)) {
      const conflict: ConsoleIssue = {
        ...issue,
        expectedRevision:
          issue.expectedRevision ?? model.snapshot?.revision ?? null,
      };
      pendingIntents.delete(request.actionId);
      setModel({
        busy: null,
        issue: null,
        conflict,
        retryAvailable: false,
      });
      notify();
      return;
    }

    if (isAmbiguousFailure(error)) {
      retryIntent = {
        ...request,
        type: "write",
      };
      setModel({
        busy: null,
        issue,
        retryAvailable: true,
      });
      notify();
      return;
    }

    setModel({
      busy: null,
      issue,
      retryAvailable: false,
      ...(managerDenied ? { manageAccess: "denied" } : {}),
    });
    notify();
  }

  async function executeWrite(request: WriteRequest): Promise<void> {
    try {
      const result = await request.replay(request.key);
      if (!isAttemptCurrent(request.owner)) {
        return;
      }
      await completeWriteSuccess(request, result);
    } catch (error) {
      if (!isAttemptCurrent(request.owner)) {
        return;
      }
      handleWriteFailure(request, error);
    }
  }

  function handleBootstrapFailure(
    request: {
      readonly actionId: string;
      readonly key: string;
      readonly fingerprint: string;
      readonly owner: number;
      readonly replay: (
        idempotencyKey: string,
      ) => Promise<ApiBootstrapResult>;
    },
    error: unknown,
  ): void {
    if (!isAttemptCurrent(request.owner)) {
      return;
    }
    const issue = toConsoleIssue(error);
    if (isAmbiguousFailure(error)) {
      retryIntent = {
        type: "bootstrap",
        actionId: request.actionId,
        label: request.actionId,
        key: request.key,
        fingerprint: request.fingerprint,
        owner: request.owner,
        replay: request.replay,
      };
      setModel({
        busy: null,
        issue,
        retryAvailable: true,
      });
      notify();
      return;
    }
    setModel({
      busy: null,
      issue,
      retryAvailable: false,
    });
    notify();
  }

  async function completeBootstrapSuccess(
    owner: number,
    result: ApiBootstrapResult,
  ): Promise<void> {
    if (!isAttemptCurrent(owner)) {
      return;
    }
    pendingIntents.delete("bootstrap");
    retryIntent = null;
    storage.rememberProject(result.projectId);
    setModel({
      notice: { tone: "success", message: "项目已创建。" },
      conflict: null,
    });
    await openProject(result.projectId);
    if (!isAttemptCurrent(owner)) {
      // openProject switches project and invalidates this attempt; its load
      // already released/replaced the lock.
      return;
    }
    setModel({ busy: null });
    notify();
  }

  async function retryMutation(): Promise<void> {
    if (destroyed || model.busy !== null || !model.retryAvailable) {
      return;
    }
    const intent = retryIntent;
    if (intent === null) {
      return;
    }

    if (intent.type === "bootstrap") {
      const owner = acquireMutationOwner(intent.label, false);
      if (owner === null) {
        return;
      }
      const attempt = { ...intent, owner };
      try {
        const result = await attempt.replay(attempt.key);
        if (!isAttemptCurrent(attempt.owner)) {
          return;
        }
        await completeBootstrapSuccess(attempt.owner, result);
      } catch (error) {
        if (!isAttemptCurrent(attempt.owner)) {
          return;
        }
        handleBootstrapFailure(attempt, error);
      }
      return;
    }

    if (model.projectId !== intent.projectId) {
      // The project changed while the retry was pending; replaying an old
      // write into a different project is never safe.
      retryIntent = null;
      setModel({ retryAvailable: false });
      notify();
      return;
    }

    const owner = acquireMutationOwner(intent.label, false);
    if (owner === null) {
      return;
    }
    const attempt = { ...intent, owner };

    try {
      const result = await attempt.replay(attempt.key);
      if (!isAttemptCurrent(attempt.owner)) {
        return;
      }
      await completeWriteSuccess(attempt, result);
    } catch (error) {
      if (!isAttemptCurrent(attempt.owner)) {
        return;
      }
      handleWriteFailure(attempt, error);
    }
  }

  // ---- User intent: connection and navigation ----------------------------

  function updateDraft<K extends DraftKind>(
    kind: K,
    patch: DraftPatch<K>,
  ): void {
    if (destroyed) {
      return;
    }
    const next = {
      ...model.drafts[kind],
      ...patch,
    };
    const drafts = {
      ...model.drafts,
      [kind]: next,
    };
    setModel({ drafts });
    invalidatePendingIntents();
    // Deliberately no notify(): typing must not re-render the whole shell or
    // steal focus. Callers read the updated draft through getModel().
  }

  // ---- User intent: commands ---------------------------------------------

  async function bootstrapProject(draft: BootstrapDraft): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue(
        "NOT_CONNECTED",
        "请先连接 API 再创建项目。",
      );
      return;
    }
    const activeClient = client;
    const body = {
      name: draft.name,
      objective: emptyToNull(draft.objective),
    };
    const fingerprint = JSON.stringify(body);
    const start = beginMutation("bootstrap", fingerprint, "project:bootstrap");
    if (start === null) {
      return;
    }
    const replay = (
      idempotencyKey: string,
    ): Promise<ApiBootstrapResult> =>
      activeClient.bootstrapProject({ ...body, idempotencyKey });

    try {
      const result = await replay(start.key);
      if (!isAttemptCurrent(start.owner)) {
        return;
      }
      await completeBootstrapSuccess(start.owner, result);
    } catch (error) {
      if (!isAttemptCurrent(start.owner)) {
        return;
      }
      handleBootstrapFailure(
        {
          actionId: "bootstrap",
          key: start.key,
          fingerprint,
          owner: start.owner,
          replay,
        },
        error,
      );
    }
  }

  async function submitBrief(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    let input: CaptureBriefInput;
    try {
      input = buildBriefInput(model.drafts.brief);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = { ...input, expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = "brief:create";
    const start = beginMutation(actionId, fingerprint, "brief:create");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "brief:create",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.captureBrief(context.projectId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "前置资产已记录。",
      draftToClear: "brief",
    });
  }

  async function submitItem(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    let input: CreateItemInput;
    let originBriefVersion: {
      entityType: "brief";
      entityId: string;
      version: number;
    };
    try {
      const briefId = model.drafts.item.originBriefId.trim();
      if (briefId.length === 0) {
        throw new InputError(
          "ITEM_ORIGIN_BRIEF_REQUIRED",
          "创建工作项前请选择一个已评审需求。",
        );
      }
      const briefRecord = model.briefs.records.find(
        (record) => record.entityId === briefId,
      );
      if (briefRecord === undefined) {
        throw new InputError(
          "ITEM_ORIGIN_BRIEF_NOT_LOADED",
          "所选需求尚未加载完整，请刷新后重试。",
        );
      }
      if (
        briefRecord.data.status !== "shaped" &&
        briefRecord.data.status !== "adopted"
      ) {
        throw new InputError(
          "ITEM_ORIGIN_BRIEF_NOT_REVIEWED",
          "只能在已成型或已采纳的需求下创建工作项。",
        );
      }
      originBriefVersion = {
        entityType: "brief",
        entityId: briefId,
        version: briefRecord.version,
      };
      input = buildItemInput(model.drafts.item);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = {
      ...input,
      expectedRevision: revision,
      expectedVersions: [originBriefVersion],
    };
    const fingerprint = JSON.stringify(body);
    const actionId = "item:create";
    const start = beginMutation(actionId, fingerprint, "item:create");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "item:create",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.createItem(context.projectId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "工作项已创建。",
      draftToClear: "item",
    });
  }

  async function submitMilestone(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    let input: CreateMilestoneInput;
    try {
      input = buildMilestoneInput(model.drafts.milestone);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = { ...input, expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = "milestone:create";
    const start = beginMutation(actionId, fingerprint, "milestone:create");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "milestone:create",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.createMilestone(context.projectId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "里程碑已创建。",
      draftToClear: "milestone",
    });
  }

  /**
   * Cancel an open milestone. Released milestones are frozen and cancelled
   * ones cannot be cancelled again; the server enforces both, the guards here
   * only keep an obviously invalid click from reaching it.
   */
  async function cancelMilestone(milestoneId: string): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    const id = milestoneId.trim();
    const milestone = model.milestones.records.find(
      (record) => record.data.id === id,
    )?.data;
    if (milestone === undefined) {
      showLocalIssue("MILESTONE_NOT_FOUND", "请先选择要取消的里程碑。");
      return;
    }
    if (milestone.status !== "open") {
      showLocalIssue("MILESTONE_NOT_OPEN", "只有开放中的里程碑可以取消。");
      return;
    }
    const body = { expectedRevision: revision };
    const fingerprint = JSON.stringify({ milestoneId: id, ...body });
    const actionId = `milestone:cancel:${id}`;
    const start = beginMutation(actionId, fingerprint, "milestone:cancel");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "milestone:cancel",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.cancelMilestone(context.projectId, id, {
          ...body,
          idempotencyKey,
        }),
      successMessage: `里程碑「${milestone.name}」已取消。`,
      draftToClear: null,
    });
    if (
      !destroyed &&
      model.projectId === context.projectId &&
      model.issue === null &&
      model.dialog?.type === "milestone-cancel"
    ) {
      closeDialog();
    }
  }

  async function submitRelease(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    let input: PrepareReleaseInput;
    try {
      input = buildReleaseInput(model.drafts.release);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = { ...input, expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = "release:prepare";
    const start = beginMutation(actionId, fingerprint, "release:prepare");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "release:prepare",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.prepareRelease(context.projectId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "发布已准备。",
      draftToClear: "release",
    });
  }

  /**
   * Owner publish. The typed version is a client-side confirmation only; the
   * server receives expectedRevision and re-authorizes `release.publish`.
   */
  async function submitPublish(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    const draft = model.drafts.releasePublish;
    const releaseId = draft.releaseId.trim();
    const release = model.releases.records.find(
      (record) => record.data.id === releaseId,
    )?.data;
    if (release === undefined) {
      showLocalIssue("RELEASE_NOT_FOUND", "请先选择要发布的切片。");
      return;
    }
    if (release.status !== "prepared") {
      showLocalIssue("RELEASE_NOT_PREPARED", "只有已准备的切片可以发布。");
      return;
    }
    if (draft.confirmation.trim() !== release.version) {
      showLocalIssue(
        "PUBLISH_CONFIRMATION_MISMATCH",
        `请输入版本号 ${release.version} 以确认发布。`,
      );
      return;
    }
    const body = { expectedRevision: revision };
    const fingerprint = JSON.stringify({ releaseId, ...body });
    const actionId = `release:publish:${releaseId}`;
    const start = beginMutation(actionId, fingerprint, "release:publish");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "release:publish",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.publishRelease(context.projectId, releaseId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: `发布 ${release.version} 已记录，里程碑已冻结。`,
      draftToClear: "releasePublish",
    });
  }

  /**
   * Owner discard. It is the only way out of a milestone whose prepared slice
   * no longer matches (for example after a new item was added).
   */
  async function discardRelease(releaseId: string): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    const id = releaseId.trim();
    const release = model.releases.records.find(
      (record) => record.data.id === id,
    )?.data;
    if (release === undefined) {
      showLocalIssue("RELEASE_NOT_FOUND", "请先选择要取消发布的切片。");
      return;
    }
    if (release.status !== "prepared") {
      showLocalIssue(
        "RELEASE_NOT_PREPARED",
        "只有已准备的切片可以取消发布。",
      );
      return;
    }
    const body = { expectedRevision: revision };
    const fingerprint = JSON.stringify({ releaseId: id, ...body });
    const actionId = `release:discard:${id}`;
    const start = beginMutation(actionId, fingerprint, "release:discard");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "release:discard",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.discardRelease(context.projectId, id, {
          ...body,
          idempotencyKey,
        }),
      successMessage: `发布 ${release.version} 已取消，里程碑可重新准备。`,
      draftToClear: null,
    });
    if (
      !destroyed &&
      model.projectId === context.projectId &&
      model.issue === null &&
      model.dialog?.type === "release-discard"
    ) {
      closeDialog();
    }
  }

  async function submitCompletion(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    const draft = model.drafts.completion;
    if (draft.itemId.trim().length === 0) {
      showLocalIssue(
        "INVALID_INPUT",
        "记录完成前请先选择工作项。",
      );
      return;
    }
    let completion: ItemCompletionInput;
    let itemVersion: ApiEntityVersionRef;
    try {
      completion = buildCompletionInput(draft).completion;
      itemVersion = requireItemVersion(draft.itemId);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = {
      to: "done" as const,
      completion,
      expectedRevision: revision,
      expectedVersions: [itemVersion],
    };
    const fingerprint = JSON.stringify(body);
    const actionId = `item:complete:${draft.itemId}`;
    const start = beginMutation(actionId, fingerprint, "item:complete");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "item:complete",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.transitionItem(context.projectId, draft.itemId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "工作项已完成。",
      draftToClear: "completion",
    });
  }

  async function submitBlock(): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    const draft: BlockDraft = model.drafts.block;
    if (draft.itemId.trim().length === 0) {
      showLocalIssue(
        "INVALID_INPUT",
        "更改阻塞状态前请先选择工作项。",
      );
      return;
    }
    let itemVersion: ApiEntityVersionRef;
    try {
      itemVersion = requireItemVersion(draft.itemId);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = {
      blocked: draft.blocked,
      reason: emptyToNull(draft.reason),
      expectedRevision: revision,
      expectedVersions: [itemVersion],
    };
    const fingerprint = JSON.stringify(body);
    const actionId = `item:block:${draft.itemId}`;
    const start = beginMutation(actionId, fingerprint, "item:block");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "item:block",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.blockItem(context.projectId, draft.itemId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: draft.blocked
        ? "工作项已阻塞。"
        : "工作项已解除阻塞。",
      draftToClear: "block",
    });
  }

  async function transitionBrief(
    briefId: string,
    to:
      | "captured"
      | "discussing"
      | "shaped"
      | "adopted"
      | "parked"
      | "rejected",
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    if (briefId.trim().length === 0) {
      showLocalIssue("INVALID_INPUT", "前置资产 ID 为必填项。");
      return;
    }
    const body = { to, expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = `brief:transition:${briefId}`;
    const start = beginMutation(actionId, fingerprint, "brief:transition");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "brief:transition",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.transitionBrief(context.projectId, briefId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: `前置资产已移至「${statusLabel(to)}」。`,
      draftToClear: null,
    });
  }

  /**
   * Brief 条目时间线读取（B069）。原话条目是捕获时写入的不可变首条，讨论条目
   * 只追加；时间线按实体按需加载，不进全局模型。读取失败返回空并给出问题提示，
   * 绝不用空列表假装"没有记录"。
   */
  async function loadBriefEntries(
    briefId: string,
  ): Promise<readonly ApiBriefEntry[]> {
    if (destroyed) {
      return [];
    }
    const context = requireProjectContext();
    if (context === null) {
      return [];
    }
    if (briefId.trim().length === 0) {
      showLocalIssue("INVALID_INPUT", "前置资产 ID 为必填项。");
      return [];
    }
    const generation = loadGeneration;
    try {
      const entries: ApiBriefEntry[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < TIMELINE_MAX_PAGES; page += 1) {
        const result = await context.client.listBriefEntries(
          context.projectId,
          briefId,
          { limit: TIMELINE_PAGE_SIZE, ...(cursor === null ? {} : { cursor }) },
        );
        entries.push(...result.items);
        cursor = result.nextCursor;
        if (cursor === null) {
          break;
        }
      }
      if (destroyed || generation !== loadGeneration) {
        return [];
      }
      return entries;
    } catch (error) {
      if (!destroyed && generation === loadGeneration) {
        setModel({ issue: toConsoleIssue(error) });
        notify();
      }
      return [];
    }
  }

  /** 追加一条讨论条目；原话条目不可改写，只由捕获时写入。 */
  async function appendBriefEntry(
    briefId: string,
    input: { entryKind: "statement" | "discussion"; body: string },
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    if (briefId.trim().length === 0) {
      showLocalIssue("INVALID_INPUT", "前置资产 ID 为必填项。");
      return;
    }
    const bodyText = input.body.trim();
    if (bodyText.length === 0) {
      showLocalIssue("INVALID_INPUT", "条目内容为必填项。");
      return;
    }
    let briefVersion: ApiEntityVersionRef;
    try {
      briefVersion = requireBriefVersion(briefId);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = {
      entryKind: input.entryKind,
      body: bodyText,
      expectedRevision: revision,
      expectedVersions: [briefVersion],
    };
    const fingerprint = JSON.stringify(body);
    const actionId = `brief:entry:${briefId}`;
    const start = beginMutation(actionId, fingerprint, "brief:entry");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "brief:entry",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.appendBriefEntry(context.projectId, briefId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "条目已追加。",
      draftToClear: null,
    });
  }

  /** 成员的实体历史读取（B070）：状态、字段、关联与条目变更，含双维度操作人。 */
  async function loadEntityHistory(
    entityType: "brief" | "item" | "decision",
    entityId: string,
  ): Promise<readonly ApiEntityHistoryEntry[]> {
    if (destroyed) {
      return [];
    }
    const context = requireProjectContext();
    if (context === null) {
      return [];
    }
    if (entityId.trim().length === 0) {
      showLocalIssue("INVALID_INPUT", "实体 ID 为必填项。");
      return [];
    }
    const generation = loadGeneration;
    try {
      const rows: ApiEntityHistoryEntry[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < TIMELINE_MAX_PAGES; page += 1) {
        const result = await context.client.listEntityHistory(
          context.projectId,
          entityType,
          entityId,
          { limit: TIMELINE_PAGE_SIZE, ...(cursor === null ? {} : { cursor }) },
        );
        rows.push(...result.items);
        cursor = result.nextCursor;
        if (cursor === null) {
          break;
        }
      }
      if (destroyed || generation !== loadGeneration) {
        return [];
      }
      return rows;
    } catch (error) {
      if (!destroyed && generation === loadGeneration) {
        setModel({ issue: toConsoleIssue(error) });
        notify();
      }
      return [];
    }
  }

  async function transitionItem(
    itemId: string,
    to: "todo" | "in_progress" | "cancelled",
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    if (itemId.trim().length === 0) {
      showLocalIssue("INVALID_INPUT", "工作项 ID 为必填项。");
      return;
    }
    let itemVersion: ApiEntityVersionRef;
    try {
      itemVersion = requireItemVersion(itemId);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = { to, expectedRevision: revision, expectedVersions: [itemVersion] };
    const fingerprint = JSON.stringify(body);
    const actionId = `item:transition:${itemId}`;
    const start = beginMutation(actionId, fingerprint, "item:transition");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "item:transition",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.transitionItem(context.projectId, itemId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: `工作项已移至「${statusLabel(to)}」。`,
      draftToClear: null,
    });
  }

  /**
   * Records a decision (I033). The draft lives in the view, so a 409 keeps it
   * untouched and only a deliberate "刷新并保留草稿" re-reads the project before
   * the user may submit again; a 403 is stated in place and never retried.
   */
  async function submitDecision(draft: DecisionDraft): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    let input: RecordDecisionInput;
    try {
      input = buildDecisionInput(draft);
    } catch (error) {
      failLocally(error);
      return;
    }
    const body = { ...input, expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = "decision:record";
    const start = beginMutation(actionId, fingerprint, "decision:record");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "decision:record",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.recordDecision(context.projectId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "决策已记录。",
      draftToClear: null,
    });
  }

  /**
   * Supersedes an existing decision. There is deliberately no "accept" command:
   * the API only exposes record and supersede, so the console must not invent a
   * third transition.
   */
  async function supersedeDecision(decisionId: string): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    if (decisionId.trim().length === 0) {
      showLocalIssue("INVALID_INPUT", "决策 ID 为必填项。");
      return;
    }
    const body = { expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = `decision:supersede:${decisionId}`;
    const start = beginMutation(actionId, fingerprint, "decision:supersede");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "decision:supersede",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.supersedeDecision(context.projectId, decisionId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "决策已被取代。",
      draftToClear: null,
    });
  }

  /**
   * Grants a membership (I033). The membership ID is derived server-side from
   * `projectId + principalId`, so the console never supplies or probes one.
   * A 403 (not a manager, or an agent/service actor) is stated in place and
   * never retried; a last-owner rejection is a server answer, not a client rule.
   */
  async function grantMembership(
    principalId: string,
    role: MembershipRole,
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    const principal = principalId.trim();
    if (principal.length === 0) {
      showLocalIssue("INVALID_INPUT", "主体 ID 为必填项。");
      return;
    }
    const body = { principalId: principal, role, expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = `membership:grant:${principal}`;
    const start = beginMutation(actionId, fingerprint, "membership:grant");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "membership:grant",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.grantMembership(context.projectId, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "成员已授予。",
      draftToClear: null,
      provesManager: true,
    });
  }

  /** Changes the role of one membership; the server owns the role matrix. */
  async function changeMembershipRole(
    membershipId: string,
    role: MembershipRole,
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    const membership = membershipId.trim();
    if (membership.length === 0) {
      showLocalIssue("INVALID_INPUT", "成员 ID 为必填项。");
      return;
    }
    const body = { role, expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = `membership:changeRole:${membership}`;
    const start = beginMutation(actionId, fingerprint, "membership:changeRole");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "membership:changeRole",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.changeMembershipRole(context.projectId, membership, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "成员角色已变更。",
      draftToClear: null,
      provesManager: true,
    });
  }

  /**
   * Revokes a membership. The console deliberately does not pre-judge the
   * last-owner rule: the server rejects it and the view shows that rejection
   * in place instead of hiding an action the caller may legitimately take.
   */
  async function revokeMembership(membershipId: string): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const revision = requireRevision();
    if (revision === null) {
      return;
    }
    const membership = membershipId.trim();
    if (membership.length === 0) {
      showLocalIssue("INVALID_INPUT", "成员 ID 为必填项。");
      return;
    }
    const body = { expectedRevision: revision };
    const fingerprint = JSON.stringify(body);
    const actionId = `membership:revoke:${membership}`;
    const start = beginMutation(actionId, fingerprint, "membership:revoke");
    if (start === null) {
      return;
    }
    await executeWrite({
      actionId,
      projectId: context.projectId,
      label: "membership:revoke",
      key: start.key,
      owner: start.owner,
      fingerprint,
      replay: (idempotencyKey) =>
        context.client.revokeMembership(context.projectId, membership, {
          ...body,
          idempotencyKey,
        }),
      successMessage: "成员已撤销。",
      draftToClear: null,
      provesManager: true,
    });
  }

  /**
   * Admin audit read (I033, membership). The server re-authenticates `project.update`
   * on every call and refuses agents/delegated actors; a 403 is recorded as
   * `denied` so the view falls back to ordinary activity instead of degrading.
   * Queries stay bounded and project-scoped; the cursor is opaque.
   */
  async function loadAuditDetails(
    query: AuditDetailQuery,
    mode: "replace" | "append",
  ): Promise<void> {
    if (destroyed) {
      return;
    }
    const context = requireProjectContext();
    if (context === null) {
      return;
    }
    const cursor =
      mode === "append" ? model.auditDetails.nextCursor : null;
    if (mode === "append" && cursor === null) {
      return;
    }
    const generation = loadGeneration;
    const projectId = context.projectId;
    setModel({
      auditDetails: { ...model.auditDetails, status: "loading" },
    });
    notify();
    try {
      const page = await context.client.listAuditEventDetails(projectId, {
        ...query,
        limit: 50,
        ...(cursor === null ? {} : { cursor }),
      });
      if (destroyed || generation !== loadGeneration || model.projectId !== projectId) {
        return;
      }
      const records =
        mode === "append"
          ? [...model.auditDetails.records, ...page.items]
          : page.items;
      setModel({
        auditDetails: {
          records,
          complete: page.nextCursor === null,
          nextCursor: page.nextCursor,
          status: "ready",
        },
      });
      notify();
    } catch (error) {
      if (destroyed || generation !== loadGeneration || model.projectId !== projectId) {
        return;
      }
      const issue = toConsoleIssue(error);
      if (issue.status === 403) {
        setModel({
          manageAccess: "denied",
          auditDetails: {
            records: [],
            complete: true,
            nextCursor: null,
            status: "denied",
          },
        });
        notify();
        return;
      }
      setModel({
        issue,
        auditDetails: { ...model.auditDetails, status: "failed" },
      });
      notify();
    }
  }

  /** Repository bindings read (project.read); failures never fake an empty list. */
  let loadingAgents = false;

  /**
   * Own agents (agent credentials). Reads are account-level, not project-scoped: they
   * need no revision and never fake an empty roster on failure.
   */
  async function loadAgents(): Promise<void> {
    if (destroyed || client === null || !model.connected || loadingAgents) {
      return;
    }
    loadingAgents = true;
    const activeClient = client;
    const previousStatus = model.agents.status;
    setModel({ agents: { ...model.agents, status: "loading" } });
    notify();
    try {
      const page = await activeClient.listAgents();
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        agents: { records: page.agents, status: "ready" },
        issue: previousStatus === "failed" ? null : model.issue,
      });
      notify();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      const issue = toConsoleIssue(error);
      setModel({
        issue,
        agents: {
          records: [],
          status: issue.status === 403 ? "forbidden" : "failed",
        },
      });
      notify();
    } finally {
      loadingAgents = false;
    }
  }

  async function createAgent(displayName: string): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const name = displayName.trim();
    if (name.length === 0) {
      showLocalIssue("INVALID_INPUT", "显示名为必填项。");
      return;
    }
    const activeClient = client;
    setModel({
      busy: "agent:create",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      const created = await activeClient.createAgent({ displayName: name });
      if (destroyed || client !== activeClient) {
        return;
      }
      const pending = "applicationId" in created;
      setModel({
        busy: null,
        notice: {
          tone: "success",
          message: pending
            ? `已提交 agent「${name}」的创建申请，等待租户管理员审核。`
            : `已创建 agent「${name}」。`,
        },
      });
      notify();
      await loadAgents();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  async function issueAgentCredential(agentId: string): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const target = model.agents.records.find(
      (agent) => agent.agentId === agentId,
    );
    const activeClient = client;
    setModel({
      busy: "agent:issue",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      const issued = await activeClient.issueAgentCredential(agentId);
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        busy: null,
        issuedCredential: {
          agentId: issued.agentId,
          agentName: target?.displayName ?? agentId,
          token: issued.token,
          expiresAt: issued.expiresAt,
          rotated: issued.rotated,
        },
        notice: {
          tone: "success",
          message: issued.rotated
            ? "已轮换凭据；旧凭据立即失效。"
            : "已签发凭据。",
        },
      });
      notify();
      await loadAgents();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  async function revokeAgentCredential(
    agentId: string,
    credentialId: string,
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const activeClient = client;
    setModel({
      busy: "agent:revoke",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      await activeClient.revokeAgentCredential(agentId, credentialId);
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        busy: null,
        notice: { tone: "success", message: "凭据已撤销。" },
      });
      notify();
      await loadAgents();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  function dismissIssuedCredential(): void {
    if (destroyed) {
      return;
    }
    setModel({ issuedCredential: null });
    notify();
  }

  let loadingUserCredentials = false;

  /** User-level credentials (agent credentials): same account-level read as agents. */
  async function loadUserCredentials(): Promise<void> {
    if (
      destroyed ||
      client === null ||
      !model.connected ||
      loadingUserCredentials
    ) {
      return;
    }
    loadingUserCredentials = true;
    const activeClient = client;
    const previousStatus = model.userCredentials.status;
    setModel({
      userCredentials: { ...model.userCredentials, status: "loading" },
    });
    notify();
    try {
      const page = await activeClient.listUserCredentials();
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        userCredentials: { records: page.credentials, status: "ready" },
        issue: previousStatus === "failed" ? null : model.issue,
      });
      notify();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      const issue = toConsoleIssue(error);
      setModel({
        issue,
        userCredentials: {
          records: [],
          status: issue.status === 403 ? "forbidden" : "failed",
        },
      });
      notify();
    } finally {
      loadingUserCredentials = false;
    }
  }

  async function issueUserCredential(label: string): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const trimmed = label.trim();
    if (trimmed.length === 0) {
      showLocalIssue("INVALID_INPUT", "设备标签为必填项。");
      return;
    }
    const activeClient = client;
    setModel({
      busy: "user-credential:issue",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      const issued = await activeClient.issueUserCredential({
        label: trimmed,
      });
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        busy: null,
        issuedUserCredential: {
          credentialId: issued.credentialId,
          label: issued.label,
          token: issued.token,
          expiresAt: issued.expiresAt,
          rotated: issued.rotated,
        },
        notice: { tone: "success", message: "已签发用户凭据。" },
      });
      notify();
      await loadUserCredentials();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  async function rotateUserCredential(
    credentialId: string,
    label?: string,
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const trimmed = label?.trim();
    if (trimmed !== undefined && trimmed.length === 0) {
      showLocalIssue("INVALID_INPUT", "设备标签不能为空。");
      return;
    }
    const activeClient = client;
    setModel({
      busy: "user-credential:rotate",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      const issued = await activeClient.rotateUserCredential(
        credentialId,
        trimmed === undefined ? {} : { label: trimmed },
      );
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        busy: null,
        issuedUserCredential: {
          credentialId: issued.credentialId,
          label: issued.label,
          token: issued.token,
          expiresAt: issued.expiresAt,
          rotated: issued.rotated,
        },
        notice: {
          tone: "success",
          message: "已轮换凭据；旧凭据立即失效。",
        },
      });
      notify();
      await loadUserCredentials();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  async function revokeUserCredential(credentialId: string): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const activeClient = client;
    setModel({
      busy: "user-credential:revoke",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      await activeClient.revokeUserCredential(credentialId);
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        busy: null,
        notice: { tone: "success", message: "用户凭据已撤销。" },
      });
      notify();
      await loadUserCredentials();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  function dismissIssuedUserCredential(): void {
    if (destroyed) {
      return;
    }
    setModel({ issuedUserCredential: null });
    notify();
  }

  async function setAgentFrozen(
    agentId: string,
    frozen: boolean,
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const activeClient = client;
    setModel({
      busy: "agent:freeze",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      if (frozen) {
        await activeClient.freezeAgent(agentId);
      } else {
        await activeClient.unfreezeAgent(agentId);
      }
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        busy: null,
        notice: {
          tone: "success",
          message: frozen
            ? "已冻结该 agent；其凭据立即停止生效。"
            : "已解冻该 agent。",
        },
      });
      notify();
      await loadAgents();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  let loadingAgentGovernance = false;

  /** Tenant-level agent governance (agent credentials); a 403 lands as `forbidden`. */
  async function loadAgentGovernance(): Promise<void> {
    if (
      destroyed ||
      client === null ||
      !model.connected ||
      loadingAgentGovernance
    ) {
      return;
    }
    loadingAgentGovernance = true;
    const activeClient = client;
    setModel({
      agentGovernance: { ...model.agentGovernance, status: "loading" },
    });
    notify();
    try {
      const [policy, page] = await Promise.all([
        activeClient.getAgentRegistrationPolicy(),
        activeClient.listAgentApplications({ scope: "tenant" }),
      ]);
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        agentGovernance: {
          policy: policy.registrationPolicy,
          applications: page.applications,
          status: "ready",
        },
      });
      notify();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      const issue = toConsoleIssue(error);
      setModel({
        issue: issue.status === 403 ? null : issue,
        agentGovernance: {
          policy: null,
          applications: [],
          status: issue.status === 403 ? "forbidden" : "failed",
        },
      });
      notify();
    } finally {
      loadingAgentGovernance = false;
    }
  }

  async function updateAgentPolicy(policy: "auto" | "review"): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const activeClient = client;
    setModel({
      busy: "agent:policy",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      await activeClient.updateAgentRegistrationPolicy(policy);
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        busy: null,
        notice: {
          tone: "success",
          message:
            policy === "review"
              ? "已切换为审核制；新 agent 创建需租户管理员批准。"
              : "已切换为自动通过；新 agent 创建立即生效。",
        },
      });
      notify();
      await loadAgentGovernance();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  async function decideAgentApplication(
    applicationId: string,
    decision: "approve" | "reject",
  ): Promise<void> {
    if (destroyed || model.busy !== null) {
      return;
    }
    if (client === null || !model.connected) {
      showLocalIssue("NOT_CONNECTED", "请先连接 API。");
      return;
    }
    const activeClient = client;
    setModel({
      busy: "agent:application",
      issue: null,
      notice: null,
      retryAvailable: false,
    });
    notify();
    try {
      if (decision === "approve") {
        await activeClient.approveAgentApplication(applicationId);
      } else {
        await activeClient.rejectAgentApplication(applicationId);
      }
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({
        busy: null,
        notice: {
          tone: "success",
          message: decision === "approve" ? "已批准申请。" : "已驳回申请。",
        },
      });
      notify();
      await loadAgentGovernance();
    } catch (error) {
      if (destroyed || client !== activeClient) {
        return;
      }
      setModel({ busy: null, issue: toConsoleIssue(error) });
      notify();
    }
  }

  function dismissFeedback(): void {    if (destroyed) {
      return;
    }
    // The toast region is the only caller: dismiss the transient notice, but do
    // not hide a conflict/error banner that still requires a decision.
    setModel({ notice: null });
    notify();
  }

  // ---- Lifecycle ---------------------------------------------------------

  function handleHashChange(): void {
    if (destroyed) {
      return;
    }
    applyRoute(parseConsoleRoute(readLocationHash(windowRef)));
  }

  if (windowRef !== null) {
    windowRef.addEventListener("hashchange", handleHashChange);
  }

  function destroy(): void {
    if (destroyed) {
      return;
    }
    destroyed = true;
    loadGeneration += 1;
    mutationOwner += 1;
    loadingProjectId = null;
    cancelNoticeTimer();
    clearDialogBaseline();
    if (windowRef !== null) {
      windowRef.removeEventListener("hashchange", handleHashChange);
    }
    listeners.clear();
    pendingIntents.clear();
    retryIntent = null;
    setModel({ busy: null, retryAvailable: false });
    client = null;
    session.clear();
  }

  function subscribe(
    listener: (currentModel: Readonly<ConsoleModel>) => void,
  ): () => void {
    if (destroyed) {
      return () => {
        // No subscription exists after destroy.
      };
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * Reads the deployment profile of the origin that serves this Console.
   *
   * The health endpoint is anonymous and names the deployment. A failed probe
   * keeps the team default, so a Console served from somewhere else never
   * hides an entry by accident (Solo credentials).
   */
  async function probeDeploymentProfile(): Promise<void> {
    if (destroyed || windowRef === null) {
      return;
    }
    const origin = windowRef.location?.origin ?? "";
    if (origin.length === 0) {
      return;
    }
    try {
      const response = await fetch(`${origin}/healthz`, {
        credentials: "omit",
        redirect: "error",
      });
      if (!response.ok) {
        return;
      }
      const body = (await response.json()) as { readonly profile?: unknown };
      if (body.profile === "solo") {
        setModel({ deploymentProfile: "solo" });
      }
    } catch {
      // The team default stays in place when the probe fails.
    }
  }

  const actions: ConsoleActions = {
    connect,
    restoreSession,
    probeTenantAdmin,
    probeDeploymentProfile,
    disconnect,
    openProject,
    bootstrapProject,
    navigate,
    refresh,
    refreshKeepDraft,
    openDialog,
    closeDialog,
    updateDraft,
    submitBrief,
    submitItem,
    submitMilestone,
    cancelMilestone,
    submitRelease,
    submitPublish,
    discardRelease,
    submitCompletion,
    submitBlock,
    submitDecision,
    supersedeDecision,
    grantMembership,
    changeMembershipRole,
    revokeMembership,
    loadAuditDetails,
    loadAgents,
    createAgent,
    issueAgentCredential,
    revokeAgentCredential,
    dismissIssuedCredential,
    loadUserCredentials,
    issueUserCredential,
    rotateUserCredential,
    revokeUserCredential,
    dismissIssuedUserCredential,
    setAgentFrozen,
    loadAgentGovernance,
    updateAgentPolicy,
    decideAgentApplication,
    transitionBrief,
    loadBriefEntries,
    appendBriefEntry,
    loadEntityHistory,
    transitionItem,
    retryMutation,
    dismissFeedback,
    loadAgentAuthorizeContext,
    authorizeAgent,
    joinProjectWithAgent,
  };

  return {
    getModel: () => model,
    getClient: () => client,
    actions,
    subscribe,
    destroy,
  };
}
