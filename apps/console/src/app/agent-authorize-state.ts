/**
 * `#/agent-authorize` state (local access, I189).
 *
 * The CLI opens `<serverUrl>/#/agent-authorize?client_id=pm-cli&redirect_uri=…`
 * in the browser. The hash router treats any query as part of the route and the
 * controller model only ever carries stable IDs, so the authorization request
 * lives in a module-scoped store the same way `#/admin` keeps the granted
 * register tab:
 *
 * - the mount reads the hash once and stores the raw query string here;
 * - the route parser only has to recognize `/agent-authorize`;
 * - `AgentAuthorizeView` parses the stored query and the controller keeps
 *   serving the route across hashchange events.
 *
 * Nothing secret is ever stored: the authorization *code* only exists in the
 * server's one-time response, and this module never sees it.
 */

/** Hash path of the authorization confirmation page. */
export const AGENT_AUTHORIZE_PATH = "/agent-authorize";

let pendingQuery: string | null = null;

/** True when the hash names the authorization page, with or without a query. */
export function isAgentAuthorizeHash(hash: string): boolean {
  if (typeof hash !== "string") {
    return false;
  }
  const hashIndex = hash.indexOf("#");
  const raw = hashIndex >= 0 ? hash.slice(hashIndex + 1) : hash;
  const queryIndex = raw.indexOf("?");
  const path = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  return path === AGENT_AUTHORIZE_PATH;
}

/**
 * Remembers the query of the current authorization page. Returns the stored
 * query when the hash does not name the page (a later hashchange), so a router
 * event that arrives without a query never erases the pending request.
 */
export function setAgentAuthorizeQuery(query: string | null): void {
  pendingQuery = query;
}

export function getAgentAuthorizeQuery(): string | null {
  return pendingQuery;
}

/** Reads the raw query of a `#/agent-authorize?...` hash, or null. */
export function readAgentAuthorizeQuery(hash: string): string | null {
  if (!isAgentAuthorizeHash(hash)) {
    return null;
  }
  const hashIndex = hash.indexOf("#");
  const raw = hashIndex >= 0 ? hash.slice(hashIndex + 1) : hash;
  const queryIndex = raw.indexOf("?");
  return queryIndex >= 0 ? raw.slice(queryIndex + 1) : "";
}

export function resetAgentAuthorizeState(): void {
  pendingQuery = null;
}
