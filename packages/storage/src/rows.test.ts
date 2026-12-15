import { describe, expect, it } from "vitest";
import {
  parseAuditEventRow,
  parseEntityRow,
  parseMembershipRow,
  parseOutboxEventRow,
  parsePrincipalRow,
  parseProjectRow,
} from "./rows.js";
import type { StorageError } from "./errors.js";

const CREATED = "2026-12-02T00:00:00.000Z";

function expectCode(action: () => unknown, code: StorageError["code"]): void {
  try {
    action();
  } catch (error) {
    expect((error as StorageError).code).toBe(code);
    return;
  }
  throw new Error(`Expected StorageError ${code}.`);
}

function projectRow(revision: unknown): Record<string, unknown> {
  return {
    id: "project-1",
    tenant_id: "tenant-1",
    data: {
      id: "project-1",
      tenantId: "tenant-1",
      name: "Project",
      objective: null,
      createdAt: CREATED,
      updatedAt: CREATED,
    },
    revision,
    created_at: CREATED,
    updated_at: CREATED,
  };
}

describe("row normalization", () => {
  it("normalizes BIGINT revisions returned as number, bigint or string", () => {
    expect(parseProjectRow(projectRow(3)).revision).toBe(3);
    expect(parseProjectRow(projectRow(BigInt(4))).revision).toBe(4);
    expect(parseProjectRow(projectRow("5")).revision).toBe(5);
  });

  it("rejects corrupt project columns and lossy revisions", () => {
    expectCode(
      () => parseProjectRow({ ...projectRow(1), tenant_id: "tenant-2" }),
      "STORAGE_FAILURE",
    );
    expectCode(
      () => parseProjectRow(projectRow("1.5")),
      "STORAGE_FAILURE",
    );
    expectCode(
      () => parseProjectRow({ ...projectRow(1), data: { id: "project-1" } }),
      "STORAGE_FAILURE",
    );
  });

  it("normalizes principal and membership rows with exact invariants", () => {
    const principal = parsePrincipalRow({
      id: "user-1",
      tenant_id: "tenant-1",
      data: {
        id: "user-1",
        kind: "user",
        tenantId: "tenant-1",
        displayName: "Owner",
        authSubject: "oidc|owner",
        createdAt: CREATED,
        updatedAt: CREATED,
      },
      created_at: CREATED,
      updated_at: CREATED,
    });
    expect(principal.id).toBe("user-1");

    const membership = parseMembershipRow({
      id: "membership-1",
      tenant_id: "tenant-1",
      project_id: "project-1",
      principal_id: "user-1",
      role: "owner",
      status: "active",
      data: {
        id: "membership-1",
        tenantId: "tenant-1",
        projectId: "project-1",
        principalId: "user-1",
        role: "owner",
        status: "active",
        createdAt: CREATED,
        updatedAt: CREATED,
        revokedAt: null,
      },
      created_at: CREATED,
      updated_at: CREATED,
      revoked_at: null,
    });
    expect(membership.status).toBe("active");

    expectCode(
      () =>
        parseMembershipRow({
          id: "membership-1",
          tenant_id: "tenant-1",
          project_id: "project-1",
          principal_id: "user-1",
          role: "owner",
          status: "revoked",
          data: {
            id: "membership-1",
            tenantId: "tenant-1",
            projectId: "project-1",
            principalId: "user-1",
            role: "owner",
            status: "revoked",
            createdAt: CREATED,
            updatedAt: CREATED,
            revokedAt: CREATED,
          },
          created_at: CREATED,
          updated_at: CREATED,
          revoked_at: null,
        }),
      "STORAGE_FAILURE",
    );
  });

  it("rejects entity data id/type mismatches", () => {
    const valid = {
      project_id: "project-1",
      entity_type: "item",
      entity_id: "item-1",
      data: { id: "item-1", title: "Item" },
      version: 1,
      created_at: CREATED,
      updated_at: CREATED,
    };
    expect(parseEntityRow(valid).entityId).toBe("item-1");
    expectCode(
      () => parseEntityRow({ ...valid, data: { id: "other" } }),
      "STORAGE_FAILURE",
    );
    expectCode(
      () =>
        parseEntityRow({
          ...valid,
          data: { id: "item-1", type: "brief" },
        }),
      "STORAGE_FAILURE",
    );
    expectCode(
      () => parseEntityRow({ ...valid, entity_type: "unknown" }),
      "STORAGE_FAILURE",
    );
  });

  it("parses audit events and keeps the frozen actor shape", () => {
    const actor = {
      actorId: "user-1",
      actorKind: "user",
      tenantId: "tenant-1",
      authSubject: "oidc|owner",
      onBehalfOf: null,
      clientId: "client-1",
      requestId: "request-1",
      correlationId: "correlation-1",
    };
    const record = parseAuditEventRow({
      sequence: BigInt(7),
      event_id: "event-1",
      project_id: "project-1",
      revision: "2",
      action: "item.write",
      actor,
      entity_type: "item",
      entity_id: "item-1",
      details: { note: "ok" },
      occurred_at: CREATED,
    });
    expect(record.sequence).toBe(7);
    expect(record.revision).toBe(2);
    expect(record.actor).toEqual(actor);
    expect(Object.keys(record.actor)).toHaveLength(8);
    expectCode(
      () =>
        parseAuditEventRow({
          sequence: 1,
          event_id: "event-2",
          project_id: "project-1",
          revision: 1,
          action: "x",
          actor: { actorId: "user-1" },
          entity_type: null,
          entity_id: null,
          details: null,
          occurred_at: CREATED,
        }),
      "STORAGE_FAILURE",
    );
  });

  it("normalizes outbox attempts and rejects invalid states", () => {
    const row = {
      id: "outbox-1",
      project_id: "project-1",
      event_type: "item.created",
      payload: { itemId: "item-1" },
      status: "pending",
      attempts: 0,
      max_attempts: 5,
      available_at: CREATED,
      lease_expires_at: null,
      worker_id: null,
      last_error: null,
      created_at: CREATED,
      updated_at: CREATED,
    };
    const record = parseOutboxEventRow(row);
    expect(record.attempts).toBe(0);
    expect(record.maxAttempts).toBe(5);
    expect(record.status).toBe("pending");
    expectCode(
      () => parseOutboxEventRow({ ...row, status: "unknown" }),
      "STORAGE_FAILURE",
    );
    expectCode(
      () => parseOutboxEventRow({ ...row, attempts: "NaN" }),
      "STORAGE_FAILURE",
    );
  });
});