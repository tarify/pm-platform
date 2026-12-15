import { describe, expect, it } from "vitest";
import {
  DomainError,
  requireId,
  requireOneOf,
  requireText,
  requireUtcTimestamp,
  requireVerbatimText,
  uniqueIds,
} from "./common.js";

function expectDomainError(
  action: () => unknown,
  code: string,
  field?: string,
): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  if (!(caught instanceof DomainError)) {
    throw new Error(`Expected DomainError with code ${code}.`);
  }
  expect(caught.code).toBe(code);
  if (field !== undefined) {
    expect(caught.field).toBe(field);
  }
}

describe("DomainError", () => {
  it("carries a stable code, safe message and optional field", () => {
    const error = new DomainError("INVALID_ID", "ID is invalid.", "id");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(DomainError);
    expect(error.name).toBe("DomainError");
    expect(error.code).toBe("INVALID_ID");
    expect(error.message).toBe("ID is invalid.");
    expect(error.field).toBe("id");

    const fallbackField = new DomainError("INVALID_TEXT", "Text is invalid.");
    expect(fallbackField.field).toBeUndefined();
  });
});

describe("requireText", () => {
  it("returns trimmed non-empty text", () => {
    expect(requireText("  Release notes  ", "notes")).toBe("Release notes");
  });

  it("rejects empty, whitespace-only and non-string values", () => {
    expectDomainError(() => requireText("", "title"), "INVALID_TEXT", "title");
    expectDomainError(
      () => requireText("  \t\n ", "title"),
      "INVALID_TEXT",
      "title",
    );
    expectDomainError(
      () => requireText(42, "title"),
      "INVALID_TEXT",
      "title",
    );
    expectDomainError(
      () => requireText(null, "title"),
      "INVALID_TEXT",
      "title",
    );
  });
});

describe("requireVerbatimText", () => {
  it("preserves original whitespace and line breaks", () => {
    const statement = "  Keep  this statement\nverbatim.  ";
    expect(requireVerbatimText(statement, "statement")).toBe(statement);
  });

  it("rejects empty or whitespace-only statements", () => {
    expectDomainError(
      () => requireVerbatimText("", "statement"),
      "INVALID_TEXT",
      "statement",
    );
    expectDomainError(
      () => requireVerbatimText(" \n\t ", "statement"),
      "INVALID_TEXT",
      "statement",
    );
    expectDomainError(
      () => requireVerbatimText(0, "statement"),
      "INVALID_TEXT",
      "statement",
    );
  });
});

describe("requireId", () => {
  it("accepts any non-empty string without surrounding whitespace", () => {
    expect(requireId("item-1", "id")).toBe("item-1");
    expect(requireId("legacy id/with:separators", "id")).toBe(
      "legacy id/with:separators",
    );
  });

  it("rejects empty, surrounding whitespace and non-string IDs", () => {
    for (const value of ["", " id", "id ", "\tid\n", "   "]) {
      expectDomainError(() => requireId(value, "id"), "INVALID_ID", "id");
    }
    expectDomainError(() => requireId(7, "id"), "INVALID_ID", "id");
    expectDomainError(() => requireId(null, "id"), "INVALID_ID", "id");
  });
});

describe("requireOneOf", () => {
  const allowed = ["open", "released", "cancelled"] as const;

  it("returns an allowed value", () => {
    expect(requireOneOf("open", allowed, "status")).toBe("open");
  });

  it("rejects unknown choices", () => {
    expectDomainError(
      () => requireOneOf("draft", allowed, "status"),
      "INVALID_CHOICE",
      "status",
    );
    expectDomainError(
      () => requireOneOf(1, allowed, "status"),
      "INVALID_CHOICE",
      "status",
    );
  });
});

describe("requireUtcTimestamp", () => {
  it("accepts real UTC calendar times, including 1-3 fractional digits", () => {
    const timestamps = [
      "2026-12-02T10:00:00Z",
      "2026-12-02T10:00:00.1Z",
      "2026-12-02T10:00:00.12Z",
      "2026-12-02T10:00:00.123Z",
      "2024-02-29T23:59:59.999Z",
    ];
    for (const timestamp of timestamps) {
      expect(requireUtcTimestamp(timestamp, "createdAt")).toBe(timestamp);
    }
  });

  it("rejects non-Z local or offset timestamps", () => {
    for (const timestamp of [
      "2026-12-02T10:00:00",
      "2026-12-02T10:00:00+08:00",
      "2026-12-02T10:00:00-05:00",
      "2026-12-02 10:00:00Z",
      "2026-12-02T10:00:00.1234Z",
      "2026-12-02T10:00:00Z ",
    ]) {
      expectDomainError(
        () => requireUtcTimestamp(timestamp, "createdAt"),
        "INVALID_UTC_TIMESTAMP",
        "createdAt",
      );
    }
  });

  it("rejects dates and clock times that do not exist", () => {
    for (const timestamp of [
      "2026-13-01T00:00:00Z",
      "2026-00-10T00:00:00Z",
      "2026-02-30T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-12-02T24:00:00Z",
      "2026-12-02T23:60:00Z",
      "2026-12-02T23:59:60Z",
    ]) {
      expectDomainError(
        () => requireUtcTimestamp(timestamp, "createdAt"),
        "INVALID_UTC_TIMESTAMP",
        "createdAt",
      );
    }
  });

  it("rejects non-string timestamps", () => {
    expectDomainError(
      () => requireUtcTimestamp(0, "updatedAt"),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
    expectDomainError(
      () => requireUtcTimestamp(undefined, "updatedAt"),
      "INVALID_UTC_TIMESTAMP",
      "updatedAt",
    );
  });
});

describe("uniqueIds", () => {
  it("validates and returns a new ordered array of IDs", () => {
    const input: readonly string[] = ["a", "b", "c"];
    const result = uniqueIds(input, "itemIds");
    expect(result).toEqual(["a", "b", "c"]);
    expect(result).not.toBe(input);
  });

  it("accepts an empty array", () => {
    expect(uniqueIds([], "itemIds")).toEqual([]);
  });

  it("rejects duplicate IDs", () => {
    expectDomainError(
      () => uniqueIds(["a", "b", "a"], "itemIds"),
      "DUPLICATE_ID",
      "itemIds",
    );
  });

  it("rejects invalid elements", () => {
    expectDomainError(
      () => uniqueIds(["ok", " bad"], "itemIds"),
      "INVALID_ID",
      "itemIds[1]",
    );
    expectDomainError(
      () => uniqueIds(["ok", 3] as unknown as readonly string[], "itemIds"),
      "INVALID_ID",
      "itemIds[1]",
    );
  });

  it("rejects non-array input", () => {
    expectDomainError(
      () => uniqueIds(null as unknown as readonly string[], "itemIds"),
      "INVALID_ID_LIST",
      "itemIds",
    );
    expectDomainError(
      () => uniqueIds("a" as unknown as readonly string[], "itemIds"),
      "INVALID_ID_LIST",
      "itemIds",
    );
  });
});