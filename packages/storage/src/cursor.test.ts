import { describe, expect, it } from "vitest";
import {
  decodeEntityCursor,
  decodeIdCursor,
  decodeSequenceCursor,
  encodeEntityCursor,
  encodeIdCursor,
  encodeSequenceCursor,
} from "./cursor.js";
import type { StorageError } from "./errors.js";

function expectInvalid(cursor: unknown): void {
  for (const decode of [
    decodeEntityCursor,
    decodeSequenceCursor,
    decodeIdCursor,
  ]) {
    try {
      decode(cursor);
    } catch (error) {
      expect((error as StorageError).code).toBe("INVALID_READ");
      continue;
    }
    throw new Error("Expected an invalid cursor error.");
  }
}

describe("cursor encoding", () => {
  it("round-trips entity, sequence and id cursors", () => {
    const entity = { entityType: "item" as const, entityId: "item-1" };
    expect(decodeEntityCursor(encodeEntityCursor(entity))).toEqual(entity);

    expect(
      decodeSequenceCursor(encodeSequenceCursor({ sequence: 42 })),
    ).toEqual({ sequence: 42 });

    expect(decodeIdCursor(encodeIdCursor({ id: "outbox-1" }))).toEqual({
      id: "outbox-1",
    });
  });

  it("rejects empty, malformed, non-base64 and wrong-version cursors", () => {
    expectInvalid("");
    expectInvalid("not-a-cursor");
    expectInvalid(Buffer.from("not json", "utf8").toString("base64url"));
    expectInvalid(
      Buffer.from(JSON.stringify({ v: 2, id: "x" }), "utf8").toString(
        "base64url",
      ),
    );
  });

  it("rejects cursor payloads with missing or invalid fields", () => {
    const encoded = (value: unknown): string =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    expectInvalid(encoded({ v: 1, entityType: "unknown", entityId: "x" }));
    expectInvalid(encoded({ v: 1, entityType: "item" }));
    expectInvalid(encoded({ v: 1, sequence: "not-a-number" }));
    expectInvalid(encoded({ v: 1, sequence: 1.5 }));
    expectInvalid(encoded({ v: 1, id: "" }));
  });
});