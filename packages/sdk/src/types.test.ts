import { describe, expect, it } from "vitest";
import type {
  ApiAuditActor,
  ApiAuditEventRecord,
  BootstrapProjectInput,
  SdkRequest,
} from "./index.js";

const ACTOR: ApiAuditActor = {
  actorId: "U1",
  actorKind: "user",
  onBehalfOf: null,
};

const AUDIT_EVENT: ApiAuditEventRecord = {
  sequence: 1,
  eventId: "AE-1",
  projectId: "P1",
  revision: 1,
  action: "brief.write",
  actor: ACTOR,
  entityType: "brief",
  entityId: "B1",
  occurredAt: "2026-12-03T00:00:00.000Z",
};

type ActorHasExactKeys = keyof ApiAuditActor extends
  | "actorId"
  | "actorKind"
  | "onBehalfOf"
  ? "actorId" | "actorKind" | "onBehalfOf" extends keyof ApiAuditActor
    ? true
    : false
  : false;
const actorHasExactKeys: ActorHasExactKeys = true;

type AuditRecordHasDetails = "details" extends keyof ApiAuditEventRecord
  ? true
  : false;
const auditRecordHasDetails: AuditRecordHasDetails = false;

type SensitiveAuditKeys =
  | "authSubject"
  | "clientId"
  | "requestId"
  | "correlationId";
type LeakedAuditKeys = Extract<SensitiveAuditKeys, keyof ApiAuditEventRecord>;
type AuditLeakCheck = LeakedAuditKeys extends never ? "clean" : "leak";
const auditLeakCheck: AuditLeakCheck = "clean";

type BootstrapHasClientId = "id" extends keyof BootstrapProjectInput
  ? true
  : false;
const bootstrapHasClientId: BootstrapHasClientId = false;

type RequestRedirect = SdkRequest["redirect"];
const requestRedirect: RequestRedirect = "error";

describe("SDK public types after the D020 security rework", () => {
  it("exposes only the safe audit actor projection", () => {
    expect(actorHasExactKeys).toBe(true);
    expect(ACTOR).toEqual({
      actorId: "U1",
      actorKind: "user",
      onBehalfOf: null,
    });
    expect(Object.keys(ACTOR).sort()).toEqual([
      "actorId",
      "actorKind",
      "onBehalfOf",
    ]);
  });

  it("keeps the audit record free of sensitive audit context", () => {
    expect(auditRecordHasDetails).toBe(false);
    expect(auditLeakCheck).toBe("clean");
    expect(AUDIT_EVENT.actor).toEqual(ACTOR);
    expect(Object.keys(AUDIT_EVENT)).toEqual([
      "sequence",
      "eventId",
      "projectId",
      "revision",
      "action",
      "actor",
      "entityType",
      "entityId",
      "occurredAt",
    ]);
  });

  it("does not accept a client-provided bootstrap project id", () => {
    expect(bootstrapHasClientId).toBe(false);
    const input: BootstrapProjectInput = { name: "Platform", objective: null };
    expect(input).toEqual({ name: "Platform", objective: null });
  });

  it("fixes request redirects to error", () => {
    expect(requestRedirect).toBe("error");
  });
});