/**
 * Shared workspace capability ports (local service/D5, local service, I144/I149).
 *
 * The Console owns exactly one workspace switcher, one confirmation flow and
 * one switch state machine. What differs between Web and Desktop is only where
 * the catalog is stored and how the final navigation happens, so both are
 * expressed as narrow ports:
 *
 * - `WorkspaceCatalogPort` reads and mutates the saved-workspace list;
 * - `WorkspaceNavigationPort` performs the switch itself.
 *
 * Web keeps today's behaviour: the catalog is `localStorage` and a switch only
 * disconnects the session, letting the user reconnect to another address.
 * Desktop injects a main-process-backed catalog and a two-phase
 * prepare/commit navigation. Neither port may carry a secret: no token, cookie,
 * password or DSN crosses this boundary in either direction.
 *
 * Nothing here imports Electron, Node built-ins or a local-storage package.
 */

/** Stable contract version for both ports; a mismatch hides the Desktop entry. */
export const WORKSPACE_PORT_CONTRACT_VERSION = 1;

/** Maximum entries kept by either catalog implementation. */
export const MAX_WORKSPACE_ENTRIES = 8;

/**
 * How a catalog entry is trusted.
 *
 * - `managed-local`: the machine's own managed service; it may add or remove
 *   catalog entries. connection profiles removed the local-settings surface, so no
 *   catalog kind unlocks a credential, repository or service capability;
 * - `loopback`: another explicitly saved `http://127.0.0.1:<port>` /
 *   `http://localhost:<port>` service; navigable, never privileged;
 * - `remote-https`: an explicitly saved `https://<host>[:<port>]` service;
 *   navigable, never privileged;
 * - `web`: a browser-saved address of any shape `localStorage` already allows.
 */
export type WorkspaceKind = "managed-local" | "loopback" | "remote-https" | "web";

/** One non-secret catalog entry as the shared switcher renders it. */
export interface WorkspaceEntry {
  readonly id: string;
  readonly label: string;
  /** Normalized origin (`scheme://host:port`), never a path or query. */
  readonly origin: string;
  readonly kind: WorkspaceKind;
  readonly recentProjectIds: readonly string[];
  readonly lastUsedAt: string;
}

export interface WorkspaceCatalogSnapshot {
  readonly entries: readonly WorkspaceEntry[];
  readonly activeId: string | null;
  /** Monotonic catalog version; `null` when the backing store has none. */
  readonly configVersion: number | null;
}

/**
 * Stable, non-secret failure classes shared by both adapters so the UI renders
 * one Chinese sentence per code and never an upstream body or path.
 */
export type WorkspacePortErrorKind =
  | "BRIDGE_UNAVAILABLE"
  | "ORIGIN_REJECTED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INCOMPATIBLE"
  | "UNREACHABLE"
  | "REJECTED";

export interface WorkspacePortError {
  readonly kind: WorkspacePortErrorKind;
  readonly message: string;
}

/**
 * The concrete failure thrown/rejected by every adapter.
 *
 * It is a real `Error` so it composes with `Promise` rejection and the standard
 * error tooling, while `kind` keeps the classification machine-readable and
 * independent of the message text.
 */
export class WorkspacePortFailure extends Error implements WorkspacePortError {
  readonly kind: WorkspacePortErrorKind;

  constructor(kind: WorkspacePortErrorKind, detail?: string) {
    super(detail ?? WORKSPACE_PORT_ERROR_MESSAGES[kind]);
    this.name = "WorkspacePortFailure";
    this.kind = kind;
  }
}

export const WORKSPACE_PORT_ERROR_MESSAGES: Readonly<
  Record<WorkspacePortErrorKind, string>
> = {
  BRIDGE_UNAVAILABLE: "桌面工作区目录不可用；请在 PM 桌面端使用该功能。",
  ORIGIN_REJECTED:
    "只支持 http://127.0.0.1:<端口>、http://localhost:<端口> 或显式添加的 https://<主机>[:<端口>] 服务地址。",
  NOT_FOUND: "该工作区已不在目录中，请刷新后重试。",
  CONFLICT: "工作区目录已被其他窗口修改，请刷新后重试。",
  INCOMPATIBLE: "目标服务的产品版本或接口契约不兼容，已保持当前位置。",
  UNREACHABLE: "无法连接目标服务，已保持当前位置。",
  REJECTED: "桌面端拒绝了本次工作区操作。",
};

export function workspacePortError(
  kind: WorkspacePortErrorKind,
  detail?: string,
): WorkspacePortFailure {
  return new WorkspacePortFailure(kind, detail);
}

export function isWorkspacePortError(value: unknown): value is WorkspacePortError {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    "message" in value &&
    typeof (value as WorkspacePortError).kind === "string" &&
    typeof (value as WorkspacePortError).message === "string"
  );
}

/**
 * The catalog adapter. Every mutation returns the latest snapshot so the UI
 * never guesses local state; a mutation that lost a race rejects with
 * `CONFLICT` instead of silently overwriting another window.
 */
export interface WorkspaceCatalogPort {
  readonly available: boolean;
  readonly contractVersion: number;
  /**
   * True when this page may add or remove catalog entries. Only the
   * managed-local page does (local service); the main process enforces the same
   * rule, so this flag only controls whether the UI offers the actions.
   * Missing means "no restriction" so simple test ports keep working.
   */
  readonly canManage?: boolean;
  /**
   * Asks the desktop shell to open its own host page.
   *
   * On the desktop the catalog write authority moved to the shell-owned host
   * page (local access), so the Console can no longer add or remove entries
   * itself; it asks the shell instead. The request is a managed-local
   * privilege: a remote or loopback page can never make it. Absent on the
   * Web, which owns its own catalog.
   */
  readonly openShell?: (() => Promise<void>) | undefined;
  read(): Promise<WorkspaceCatalogSnapshot>;
  add(input: { readonly label: string; readonly origin: string }): Promise<WorkspaceCatalogSnapshot>;
  remove(id: string): Promise<WorkspaceCatalogSnapshot>;
  /**
   * Records that a project was opened in a workspace.
   *
   * `origin` is the page's own current origin, used by the Web adapter to create
   * the entry the browser would otherwise only learn about later. The Desktop
   * adapter ignores it entirely and resolves the target from `id` against the
   * main process catalog, so a renderer can never name a navigation target here.
   */
  recordUse(input: {
    readonly id: string;
    readonly origin: string;
    readonly projectId: string;
    readonly now: string;
  }): Promise<WorkspaceCatalogSnapshot>;
}

/**
 * A prepared switch. The preparation id is short-lived, single-use and bound
 * to the window, workspace and origin by the main process; the renderer can
 * only echo it back, never construct a target URL.
 */
export interface WorkspacePreparation {
  readonly preparationId: string;
  readonly workspaceId: string;
  readonly origin: string;
  readonly expiresAt: string;
}

/**
 * The navigation adapter. Web only reports `canNavigate: false`, because a
 * browser cannot perform a cross-origin whole-page load; Desktop implements the
 * bounded prepare/commit pair. Session teardown is never part of this port: the
 * shared Console controller owns it, so both hosts run the same cleanup.
 */
export interface WorkspaceNavigationPort {
  readonly available: boolean;
  readonly contractVersion: number;
  /** True when the adapter can perform a real whole-page switch. */
  readonly canNavigate: boolean;
  /**
   * Validates the target and performs the bounded health/capability check.
   * Rejects with a sanitized error and leaves the current page untouched.
   */
  prepare(workspaceId: string): Promise<WorkspacePreparation>;
  /** Navigates to the prepared target; the old page is discarded by the load. */
  commit(preparation: WorkspacePreparation): Promise<void>;
}

/**
 * Normalizes a loopback origin the way the desktop catalog does.
 *
 * Returns the canonical `http://<host>:<port>` string, or null when the value
 * is not exactly a bare `127.0.0.1`/`localhost` HTTP origin. HTTPS, `[::1]`,
 * other loopback spellings, userinfo, paths, queries and fragments are all
 * rejected here as well as in the main process: the renderer only pre-validates
 * so the user gets an immediate message.
 */
export function normalizeLoopbackOrigin(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  if (text.length === 0 || text.length > 512) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  if (url.pathname !== "/" || url.search.length > 0 || url.hash.length > 0) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost") {
    return null;
  }
  if (url.port === "" || !/^\d{1,5}$/u.test(url.port)) {
    return null;
  }
  const port = Number(url.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  return `http://${host}:${String(port)}`;
}

/** Standard remote host shapes; a wildcard never matches (`*` is rejected). */
const REMOTE_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])$/u;

/**
 * Normalizes a remote HTTPS origin the way the desktop catalog does.
 *
 * Returns the canonical `https://host[:port]` string, or null. Bare `http://`,
 * userinfo, non-root paths, queries, fragments, wildcards, non-standard host
 * spellings and over-long text are all rejected here as well as in the main
 * process: the renderer only pre-validates so the user gets an immediate
 * message.
 */
export function normalizeRemoteHttpsOrigin(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  if (text.length === 0 || text.length > 512) {
    return null;
  }
  if (!/^https:\/\//u.test(text) || text.includes("*")) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  if (url.pathname !== "/" || url.search.length > 0 || url.hash.length > 0) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!REMOTE_HOST_PATTERN.test(host)) {
    return null;
  }
  if (url.port === "") {
    return `https://${host}`;
  }
  if (!/^\d{1,5}$/u.test(url.port)) {
    return null;
  }
  const port = Number(url.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  return `https://${host}:${String(port)}`;
}

/**
 * Normalizes any origin the desktop catalog accepts: a bare loopback HTTP
 * origin or a bare remote HTTPS origin.
 */
export function normalizeDesktopOrigin(value: unknown): string | null {
  return normalizeLoopbackOrigin(value) ?? normalizeRemoteHttpsOrigin(value);
}

/** True when the value is a full non-secret token/cookie/DSN shape. */
const SECRET_SHAPE_PATTERN =
  /(?:uat|agt)-[A-Za-z0-9-]{1,64}_[A-Za-z0-9_-]{16,128}|Bearer\s+[A-Za-z0-9._-]{8,}|postgres(?:ql)?:\/\/[^\s]+|password\s*[:=]\s*\S+|pm_session=[A-Za-z0-9._-]{8,}/iu;

/**
 * True when a catalog entry or its label carries a secret-shaped value.
 *
 * The desktop catalog rejects these authoritatively; the Console checks again
 * because a stale or hostile bridge could hand back anything.
 */
export function containsSecretShape(value: unknown): boolean {
  if (typeof value === "string") {
    return SECRET_SHAPE_PATTERN.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => containsSecretShape(entry));
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value as Record<string, unknown>).some(
      ([key, entry]) => containsSecretShape(key) || containsSecretShape(entry),
    );
  }
  return false;
}
