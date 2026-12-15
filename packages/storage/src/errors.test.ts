import { describe, expect, it } from "vitest";
import {
  STORAGE_ERROR_CODES,
  StorageError,
  revisionConflict,
} from "./errors.js";

describe("StorageError", () => {
  it("exposes stable codes including conflict and authorization-adjacent failures", () => {
    expect(STORAGE_ERROR_CODES).toContain("REVISION_CONFLICT");
    expect(STORAGE_ERROR_CODES).toContain("IDEMPOTENCY_CONFLICT");
    expect(STORAGE_ERROR_CODES).toContain("ENTITY_EXISTS");
    expect(STORAGE_ERROR_CODES).toContain("ENTITY_NOT_FOUND");
    expect(STORAGE_ERROR_CODES).toContain("OUTBOX_STATE_CONFLICT");
    expect(STORAGE_ERROR_CODES).toContain("MIGRATION_FAILED");
    expect(new Set(STORAGE_ERROR_CODES).size).toBe(
      STORAGE_ERROR_CODES.length,
    );
  });

  it("keeps revision metadata on conflicts", () => {
    const error = revisionConflict(3, 5);
    expect(error).toBeInstanceOf(StorageError);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.expectedRevision).toBe(3);
    expect(error.actualRevision).toBe(5);
    expect(error.message).toContain("3");
    expect(error.message).toContain("5");
  });

  it("does not add unexpected detail fields by default", () => {
    const error = new StorageError("ENTITY_EXISTS", "Entity already exists.");
    expect(error.expectedRevision).toBeUndefined();
    expect(error.actualRevision).toBeUndefined();
    expect(error.field).toBeUndefined();
    expect(JSON.stringify(error.message)).not.toContain("token");
  });
});