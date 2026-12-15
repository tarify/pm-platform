/**
 * Solo loopback identity (Solo credentials).
 *
 * The solo profile has exactly one identity: the owner. A request from a
 * loopback peer that carries no credential is resolved to that owner by the
 * server, never by the caller. The rules are deliberately narrow:
 *
 * - An explicit `Authorization` header is never masked by the fallback, so a
 *   wrong credential fails instead of silently becoming the owner.
 * - Only the `/v1` API surface is covered; `/mcp` always needs a real
 *   credential.
 * - The caller must send the console marker header. A cross-site browser
 *   request cannot set a custom header without a CORS preflight this server
 *   never approves, so a web page in the user's browser cannot act as owner.
 */
import type { IncomingMessage } from "node:http";
import type { Principal } from "@pm-platform/core";
import type {
  HttpAuthenticationResult,
  HttpAuthenticator,
} from "./http.js";
import { isLoopbackRequest } from "./loopback.js";

/** Header the Console sends on every authenticated API call. */
export const SOLO_CONSOLE_HEADER = "x-pm-console";

/** Client id recorded for loopback-derived owner requests. */
export const SOLO_LOOPBACK_CLIENT_ID = "solo-loopback-owner";

/** The API prefix the loopback fallback covers. */
export const SOLO_LOOPBACK_PATH_PREFIX = "/v1";

/** Returns the request path, or null when it cannot be parsed. */
export function requestPathname(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return null;
  }
}

function hasAuthorizationHeader(request: IncomingMessage): boolean {
  const raw = request.headers["authorization"];
  return typeof raw === "string" || Array.isArray(raw);
}

/**
 * Resolves the solo owner for a credential-less loopback request.
 *
 * The base authenticator keeps every real credential path (owner token,
 * console cookie, agent and user credentials). This wrapper only adds the
 * solo fallback and never replaces an explicit credential.
 */
export class SoloLoopbackAuthenticator implements HttpAuthenticator {
  readonly #base: HttpAuthenticator;
  readonly #owner: Principal;

  constructor(base: HttpAuthenticator, owner: Principal) {
    this.#base = base;
    this.#owner = owner;
  }

  async authenticate(
    request: IncomingMessage,
  ): Promise<HttpAuthenticationResult | null> {
    const result = await this.#base.authenticate(request);
    if (result !== null) {
      return result;
    }
    if (hasAuthorizationHeader(request)) {
      // An invalid explicit credential is an error, never an owner upgrade.
      return null;
    }
    if (!isLoopbackRequest(request)) {
      return null;
    }
    const pathname = requestPathname(request);
    if (pathname === null || !pathname.startsWith(SOLO_LOOPBACK_PATH_PREFIX)) {
      // The MCP surface is never covered by the fallback.
      return null;
    }
    if (request.headers[SOLO_CONSOLE_HEADER] !== "1") {
      return null;
    }
    return {
      actor: this.#owner,
      clientId: SOLO_LOOPBACK_CLIENT_ID,
      credential: "bearer",
    };
  }
}
