/**
 * Explicit remote human-console boundary (local service, I150).
 *
 * The server keeps its default posture: listen on loopback, serve the Console
 * there, accept owner tokens, pairing/invitation exchange and account login
 * only from loopback peers. Remote human access exists only when the operator
 * lists the exact HTTPS origins in `PM_REMOTE_CONSOLE_ORIGINS`.
 *
 * The allowlist is the only trust source: the Host/Origin boundary used by the
 * request handlers is derived from the configured origins, never from values
 * the client reports. A request matches when
 *
 * - its `Host` header is exactly the configured `host[:port]` (port 443 may be
 *   omitted), and
 * - it carries no `Origin`, or an `Origin` that is byte-for-byte one of the
 *   configured `https://host[:port]` origins.
 *
 * Matching never widens the other loopback-only surfaces: owner tokens,
 * pairing-code exchange and invitation exchange stay loopback regardless of the
 * allowlist (see `local-config.ts` and `http.ts`).
 */
import type { IncomingMessage } from "node:http";

/** At most this many remote human-console origins may be configured. */
export const MAX_REMOTE_CONSOLE_ORIGINS = 8;

/** Longest accepted origin string; longer input is rejected, not truncated. */
export const MAX_REMOTE_CONSOLE_ORIGIN_LENGTH = 512;

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/u;

/** Standard host shapes only: DNS labels, IPv4 or a bracketed IPv6 literal. */
const REMOTE_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])$/u;

/** One configured remote human-console origin. */
export interface RemoteConsoleOrigin {
  /** Normalized `https://host[:port]` (default port 443 omitted). */
  readonly origin: string;
  /** Lower-case hostname; brackets are kept for IPv6 literals. */
  readonly hostname: string;
  /** Effective port (443 when the origin omits it). */
  readonly port: number;
}

/**
 * Thrown for an invalid `PM_REMOTE_CONSOLE_ORIGINS` value; the message names
 * the variable and the rule, never the offending secret-looking text.
 */
export class RemoteConsoleConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteConsoleConfigurationError";
  }
}

function configurationError(message: string): RemoteConsoleConfigurationError {
  return new RemoteConsoleConfigurationError(
    `PM_REMOTE_CONSOLE_ORIGINS ${message}`,
  );
}

/**
 * Parses the comma-separated allowlist.
 *
 * Accepted entries are exactly `https://<host>[:<port>]` with no userinfo,
 * path (a bare `/` is normalized away), query, fragment or wildcard. An
 * unset/blank value means "remote human console disabled".
 */
export function parseRemoteConsoleOrigins(
  raw: string | undefined,
): readonly RemoteConsoleOrigin[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  const parts = raw.split(",");
  if (parts.length > MAX_REMOTE_CONSOLE_ORIGINS) {
    throw configurationError(
      `accepts at most ${String(MAX_REMOTE_CONSOLE_ORIGINS)} origins.`,
    );
  }
  const origins: RemoteConsoleOrigin[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const text = part.trim();
    if (text.length === 0) {
      throw configurationError("must not contain an empty entry.");
    }
    if (text.length > MAX_REMOTE_CONSOLE_ORIGIN_LENGTH) {
      throw configurationError("contains an over-long origin.");
    }
    if (
      !/^https:\/\//u.test(text) ||
      text.includes("*") ||
      CONTROL_CHARACTER_PATTERN.test(text)
    ) {
      throw configurationError(
        "must list lowercase https://<host>[:<port>] origins without wildcards.",
      );
    }
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw configurationError("contains an unparsable origin.");
    }
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      (url.pathname !== "/" && url.pathname !== "") ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      throw configurationError(
        "must list bare https://<host>[:<port>] origins without userinfo, path, query or fragment.",
      );
    }
    const hostname = url.hostname.toLowerCase();
    if (!REMOTE_HOST_PATTERN.test(hostname)) {
      throw configurationError("contains a non-standard host name.");
    }
    const port = url.port === "" ? 443 : Number(url.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw configurationError("contains an out-of-range port.");
    }
    const origin = url.port === "" ? `https://${hostname}` : `https://${hostname}:${String(port)}`;
    if (seen.has(origin)) {
      throw configurationError("must not contain duplicate origins.");
    }
    seen.add(origin);
    origins.push({ origin, hostname, port });
  }
  return origins;
}

/** The request-facing boundary derived from the configured origins. */
export interface RemoteConsoleAccess {
  readonly enabled: boolean;
  readonly origins: readonly RemoteConsoleOrigin[];
  /** The Host header names one configured origin's host (port 443 optional). */
  allowsHost(hostHeader: string | undefined): boolean;
  /** The Origin header is absent or exactly one configured origin. */
  allowsOrigin(originHeader: string | undefined): boolean;
  /** Both of the above; the only shape accepted by the human-console gates. */
  allowsRequest(request: IncomingMessage): boolean;
}

function hostHeaderMatches(
  origin: RemoteConsoleOrigin,
  rawHost: string,
): boolean {
  const host = rawHost.toLowerCase();
  if (host === origin.hostname) {
    return origin.port === 443;
  }
  return host === `${origin.hostname}:${String(origin.port)}`;
}

function originHeaderMatches(
  origin: RemoteConsoleOrigin,
  rawOrigin: string,
): boolean {
  let url: URL;
  try {
    url = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    return false;
  }
  return url.origin === origin.origin;
}

/** Builds the immutable access object; an empty list is "disabled". */
export function createRemoteConsoleAccess(
  origins: readonly RemoteConsoleOrigin[],
): RemoteConsoleAccess {
  const list = [...origins];
  return {
    enabled: list.length > 0,
    origins: list,
    allowsHost(hostHeader: string | undefined): boolean {
      if (!this.enabled || typeof hostHeader !== "string" || hostHeader.length === 0) {
        return false;
      }
      return list.some((origin) => hostHeaderMatches(origin, hostHeader));
    },
    allowsOrigin(originHeader: string | undefined): boolean {
      if (!this.enabled) {
        return false;
      }
      if (originHeader === undefined) {
        return true;
      }
      if (typeof originHeader !== "string" || originHeader.length === 0) {
        return false;
      }
      return list.some((origin) => originHeaderMatches(origin, originHeader));
    },
    allowsRequest(request: IncomingMessage): boolean {
      if (!this.enabled) {
        return false;
      }
      const host = request.headers.host;
      if (!this.allowsHost(host)) {
        return false;
      }
      return this.allowsOrigin(request.headers.origin);
    },
  };
}

/** The disabled boundary; every method denies. */
export const DISABLED_REMOTE_CONSOLE: RemoteConsoleAccess =
  createRemoteConsoleAccess([]);

/**
 * Scheme for pairing URLs generated from one request (local service, I150).
 *
 * Derived from server-side facts only: a TLS socket, or a request that matched
 * the remote human-console allowlist (whose public surface is TLS-terminated
 * by the server or a trusted reverse proxy). Client headers such as
 * `X-Forwarded-Proto` are deliberately not consulted.
 */
export function consoleUrlScheme(
  request: IncomingMessage,
  remoteConsole: RemoteConsoleAccess,
): "http" | "https" {
  const socket = (request as { socket?: { encrypted?: unknown } }).socket;
  if (socket !== undefined && socket.encrypted === true) {
    return "https";
  }
  if (remoteConsole.enabled && remoteConsole.allowsHost(request.headers.host)) {
    return "https";
  }
  return "http";
}
