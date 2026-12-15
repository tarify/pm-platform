import { describe, expect, it } from "vitest";
import {
  MAX_JSON_NESTING_DEPTH,
  MAX_MCP_MESSAGE_BYTES,
  StrictJsonError,
  decodeStrictUtf8,
  isJsonObject,
  parseStrictJsonBytes,
  parseStrictJsonText,
} from "./json.js";

function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof StrictJsonError) {
      return error.reason;
    }
    throw error;
  }
  throw new Error("Expected the call to throw a StrictJsonError.");
}

describe("strict UTF-8 decoding", () => {
  it("decodes valid UTF-8 including non-BMP characters", () => {
    const bytes = new TextEncoder().encode('{"text":"héllo 😀"}');
    expect(decodeStrictUtf8(bytes)).toBe('{"text":"héllo 😀"}');
  });

  it("rejects invalid UTF-8 byte sequences instead of replacing them", () => {
    expect(reasonOf(() => decodeStrictUtf8(Uint8Array.from([0x7b, 0xff, 0x7d])))).toBe(
      "invalid_utf8",
    );
    expect(
      reasonOf(() => decodeStrictUtf8(Uint8Array.from([0xc3, 0x28]))),
    ).toBe("invalid_utf8");
  });

  it("rejects a raw NUL byte and NUL inside decoded text", () => {
    expect(reasonOf(() => decodeStrictUtf8(Uint8Array.from([0x61, 0x00, 0x62])))).toBe(
      "nul_character",
    );
    expect(
      reasonOf(() => parseStrictJsonText('{"a":"x\u0000y"}')),
    ).toBe("nul_character");
  });
});

describe("strict JSON parsing", () => {
  it("parses primitives, arrays and objects", () => {
    expect(parseStrictJsonText("null")).toBeNull();
    expect(parseStrictJsonText("true")).toBe(true);
    expect(parseStrictJsonText("-12.5e2")).toBe(-1250);
    expect(parseStrictJsonText(" [1, 2, {\"a\": \"b\"}] ")).toEqual([
      1,
      2,
      { a: "b" },
    ]);
  });

  it("returns null-prototype objects so unsafe keys cannot be inherited", () => {
    const value = parseStrictJsonText('{"a":1}');
    expect(isJsonObject(value)).toBe(true);
    expect(Object.getPrototypeOf(value)).toBeNull();
    expect(isJsonObject([])).toBe(false);
    expect(isJsonObject(null)).toBe(false);
    expect(isJsonObject(new Date())).toBe(false);
  });

  it("keeps escapes and surrogate pairs", () => {
    expect(parseStrictJsonText('"a\\tb\\n"')).toBe("a\tb\n");
    expect(parseStrictJsonText('"\\ud83d\\ude00"')).toBe("😀");
    expect(parseStrictJsonText('"😀"')).toBe("😀");
  });

  it("rejects duplicate object keys, including nested duplicates", () => {
    expect(reasonOf(() => parseStrictJsonText('{"a":1,"a":2}'))).toBe(
      "duplicate_key",
    );
    expect(
      reasonOf(() => parseStrictJsonText('{"outer":{"b":1,"b":2}}')),
    ).toBe("duplicate_key");
  });

  it("rejects dangerous prototype keys at any depth", () => {
    for (const key of [
      "__proto__",
      "constructor",
      "prototype",
      "__defineGetter__",
      "__defineSetter__",
    ]) {
      expect(
        reasonOf(() => parseStrictJsonText(`{"${key}":1}`)),
      ).toBe("unsafe_key");
    }
    expect(
      reasonOf(() => parseStrictJsonText('{"outer":{"__proto__":{"admin":true}}}')),
    ).toBe("unsafe_key");
  });

  it("rejects escaped NUL but accepts other escaped control characters", () => {
    expect(reasonOf(() => parseStrictJsonText('"\\u0000"'))).toBe(
      "nul_character",
    );
    expect(parseStrictJsonText('"\\u0001"')).toBe("\u0001");
    expect(reasonOf(() => parseStrictJsonText('"a\u0001b"'))).toBe(
      "invalid_json",
    );
  });

  it("rejects isolated UTF-16 surrogates in raw and escaped form", () => {
    expect(reasonOf(() => parseStrictJsonText('"\ud800"'))).toBe(
      "isolated_surrogate",
    );
    expect(reasonOf(() => parseStrictJsonText('"\\ud800"'))).toBe(
      "isolated_surrogate",
    );
    expect(reasonOf(() => parseStrictJsonText('"\\udc00"'))).toBe(
      "isolated_surrogate",
    );
    expect(reasonOf(() => parseStrictJsonText('"\\ud800x"'))).toBe(
      "isolated_surrogate",
    );
  });

  it("rejects non-finite numbers", () => {
    expect(reasonOf(() => parseStrictJsonText("1e999"))).toBe(
      "non_finite_number",
    );
    expect(reasonOf(() => parseStrictJsonText("-1e999"))).toBe(
      "non_finite_number",
    );
  });

  it("rejects empty input, BOM, trailing content and malformed JSON", () => {
    expect(reasonOf(() => parseStrictJsonText(""))).toBe("empty_input");
    expect(reasonOf(() => parseStrictJsonText("   "))).toBe("empty_input");
    expect(reasonOf(() => parseStrictJsonText("\uFEFF{}"))).toBe(
      "invalid_json",
    );
    expect(reasonOf(() => parseStrictJsonText("{} {}"))).toBe("invalid_json");
    expect(reasonOf(() => parseStrictJsonText("{a:1}"))).toBe("invalid_json");
  });

  it("enforces the nesting depth limit", () => {
    const deep = `${"[".repeat(MAX_JSON_NESTING_DEPTH + 2)}${"]".repeat(
      MAX_JSON_NESTING_DEPTH + 2,
    )}`;
    expect(reasonOf(() => parseStrictJsonText(deep))).toBe("depth_exceeded");
  });

  it("parses bytes through fatal UTF-8 plus strict JSON", () => {
    expect(
      parseStrictJsonBytes(new TextEncoder().encode('{"jsonrpc":"2.0"}')),
    ).toEqual({ jsonrpc: "2.0" });
    expect(
      reasonOf(() => parseStrictJsonBytes(Uint8Array.from([0x7b, 0xff]))),
    ).toBe("invalid_utf8");
  });

  it("uses a 256 KiB message bound", () => {
    expect(MAX_MCP_MESSAGE_BYTES).toBe(256 * 1024);
  });
});