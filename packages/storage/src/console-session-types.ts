import type { MembershipRole, Principal } from "@pm-platform/core";

export interface ConsolePairingIssueInput {
  readonly principal: Principal;
  readonly clientId: string;
  readonly label: string | null;
  readonly ttlSeconds: number;
  readonly now: Date;
}

export interface ConsolePairingResult {
  readonly pairingId: string;
  readonly code: string;
  readonly expiresAt: string;
}

export interface ConsolePairingExchangeInput {
  readonly code: string;
  readonly now: Date;
  readonly rememberDevice: boolean;
  readonly sessionTtlSeconds: number;
  readonly sessionRememberTtlSeconds: number;
  readonly absoluteMaxSeconds: number;
}

export interface ConsoleSessionIssueInput {
  readonly principal: Principal;
  readonly clientId: string;
  readonly rememberDevice: boolean;
  readonly now: Date;
  readonly sessionTtlSeconds: number;
  readonly sessionRememberTtlSeconds: number;
  readonly absoluteMaxSeconds: number;
}

export interface ConsoleSessionIssueResult {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly expiresAt: string;
  readonly absoluteExpiresAt: string;
}

export interface ConsoleSessionPrincipal {
  readonly kind: Principal["kind"];
  readonly displayName: string;
}

export interface ConsoleSessionProject {
  readonly id: string;
  readonly name: string;
  readonly role: MembershipRole;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface ConsoleSessionExchangeResult {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly expiresAt: string;
  readonly principal: ConsoleSessionPrincipal;
  readonly projects: readonly ConsoleSessionProject[];
}

export interface ConsoleSessionAuthentication {
  readonly actor: Principal;
  readonly clientId: string;
  readonly session: {
    readonly id: string;
    readonly expiresAt: string;
    readonly rememberDevice: boolean;
    readonly lastSeenAt: string | null;
    readonly absoluteExpiresAt: string | null;
  };
}

export interface ConsoleSessionRevokeInput {
  readonly sessionId: string;
  readonly principalId: string;
  readonly now: Date;
}

export interface ConsoleSessionRevokeResult {
  readonly sessionId: string;
  readonly revokedAt: string;
}

export interface ConsoleSessionRevokeAllInput {
  readonly tenantId: string;
  readonly principalId: string;
  readonly now: Date;
}

export interface ConsoleSessionListInput {
  readonly tenantId: string;
  readonly principalId: string | null;
  readonly limit: number;
  readonly cursor: string | null;
}

export interface ConsoleSessionRecord {
  readonly sessionId: string;
  readonly principalId: string;
  readonly displayName: string;
  readonly clientId: string;
  readonly rememberDevice: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly absoluteExpiresAt: string | null;
  readonly lastSeenAt: string | null;
  readonly revokedAt: string | null;
}

export interface ConsoleSessionListResult {
  readonly sessions: readonly ConsoleSessionRecord[];
  readonly nextCursor: string | null;
}

export interface ConsoleSessionRevokeForTenantInput {
  readonly sessionId: string;
  readonly tenantId: string;
  readonly now: Date;
}
