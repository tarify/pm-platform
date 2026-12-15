/**
 * Tenant-level administration port. The access layer owns identity; Core stays
 * project-scoped. The local implementation is the single owner principal, but
 * the port keeps a future table-driven policy out of the HTTP handlers.
 */
import { DomainError } from "@pm-platform/core";
import type { Principal } from "@pm-platform/core";

export interface TenantAccess {
  requireAdmin(actor: Principal): void;
  isAdmin(actor: Principal): boolean;
}

export function createLocalTenantAccess(adminPrincipalId: string): TenantAccess {
  return {
    isAdmin(actor) {
      return actor.id === adminPrincipalId;
    },
    requireAdmin(actor) {
      if (actor.id !== adminPrincipalId) {
        throw new DomainError(
          "AUTHORIZATION_DENIED",
          "The caller is not a tenant administrator.",
        );
      }
    },
  };
}
