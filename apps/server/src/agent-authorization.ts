/**
 * Browser one-click agent authorization endpoints (local access/D7).
 *
 * The transport handlers live next to the other routes in `http.ts`; this
 * module owns the parts that are easy to get wrong in isolation:
 *
 * - the per-peer budget for the anonymous loopback token exchange;
 * - the uniform mapping of storage-level rejections to the Solo error
 *   codes, so a "not mine", "frozen", "no project membership" or "unknown"
 *   agent all produce one indistinguishable 400.
 *
 * No function here logs, echoes or serializes a code, verifier or credential.
 */
import { DomainError } from "@pm-platform/core";
import { StorageError, constantTimeDigestEquals } from "@pm-platform/storage";
import type { IncomingMessage } from "node:http";

/** Per-peer budget for the anonymous loopback exchange (browser authorization item 4). */
export const AGENT_AUTHORIZATION_TOKEN_WINDOW_MS = 60_000;
export const AGENT_AUTHORIZATION_TOKEN_MAX_ATTEMPTS = 10;

const tokenAttempts = new Map<string, number[]>();

/**
 * Fixed-window per-peer limiter, mirroring the pairing-exchange limiter. The
 * map is bounded: once it grows past 1024 peers, every peer whose window has
 * fully expired is dropped.
 */
export function allowAgentAuthorizationTokenAttempt(
  request: IncomingMessage,
  nowMs: number,
): boolean {
  if (tokenAttempts.size > 1_024) {
    const staleCutoff = nowMs - AGENT_AUTHORIZATION_TOKEN_WINDOW_MS;
    for (const [peer, attempts] of tokenAttempts) {
      if (attempts.every((at) => at <= staleCutoff)) {
        tokenAttempts.delete(peer);
      }
    }
  }
  const peer = request.socket.remoteAddress ?? "unknown";
  const cutoff = nowMs - AGENT_AUTHORIZATION_TOKEN_WINDOW_MS;
  const recent = (tokenAttempts.get(peer) ?? []).filter((at) => at > cutoff);
  if (recent.length >= AGENT_AUTHORIZATION_TOKEN_MAX_ATTEMPTS) {
    tokenAttempts.set(peer, recent);
    return false;
  }
  recent.push(nowMs);
  tokenAttempts.set(peer, recent);
  return true;
}

/**
 * Test hook: clears the in-process per-peer budget. Production never calls it;
 * the window is time bound and the map is pruned.
 */
export function resetAgentAuthorizationTokenAttempts(): void {
  tokenAttempts.clear();
}

/**
 * Solo says a PKCE failure is one uniform `401 UNAUTHENTICATED`. The
 * challenge comparison uses this helper so a malformed stored value (wrong
 * length) is a mismatch rather than a crash.
 */
export function codeChallengeMatches(
  storedChallenge: string,
  derivedChallenge: string,
): boolean {
  return constantTimeDigestEquals(storedChallenge, derivedChallenge);
}

/**
 * Solo error classification for the two human confirmation endpoints.
 *
 * A rejected membership/ownership/freeze re-check and a request whose target
 * cannot be authorized share one code and one message so the endpoint never
 * discloses another user's agent. Storage-level failures stay untouched and
 * are mapped by the transport's fixed 500.
 */
export function isAgentAuthorizationRejection(error: unknown): boolean {
  if (error instanceof DomainError) {
    return true;
  }
  if (!(error instanceof StorageError)) {
    return false;
  }
  return (
    error.code === "INVALID_WRITE" || error.code === "INVALID_READ"
  );
}
