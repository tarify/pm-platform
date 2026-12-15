/**
 * Strict JSON and UTF-8 decoding for the MCP transports.
 *
 * `JSON.parse` is too permissive for a protocol boundary: it keeps the last of
 * duplicate keys, accepts `__proto__`, silently replaces invalid UTF-8 and
 * produces non-finite numbers for `1e999`. MCP requires all of those to
 * be rejected before a JSON-RPC message is dispatched.
 *
 * This module is transport-only. It never executes tools, never reads
 * credentials and never builds an actor/tenant context.
 */

/** Maximum accepted size of one MCP message (HTTP body or NDJSON line). */
export const MAX_MCP_MESSAGE_BYTES = 256 * 1024;

/** Maximum nesting depth accepted by the strict parser. */
export const MAX_JSON_NESTING_DEPTH = 64;

/** Keys that would corrupt a JavaScript object prototype if merged blindly. */
export const UNSAFE_JSON_KEYS: ReadonlySet<string> = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
]);

export type StrictJsonErrorReason =
  | "invalid_utf8"
  | "invalid_json"
  | "empty_input"
  | "duplicate_key"
  | "unsafe_key"
  | "nul_character"
  | "isolated_surrogate"
  | "non_finite_number"
  | "depth_exceeded";

/**
 * A normalized strict-JSON failure. `reason` is stable and safe to branch on;
 * the message never contains the offending text so callers cannot echo request
 * content (or secrets embedded in it) back to a client.
 */
export class StrictJsonError extends Error {
  readonly reason: StrictJsonErrorReason;

  constructor(reason: StrictJsonErrorReason, message: string) {
    super(message);
    this.name = "StrictJsonError";
    this.reason = reason;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * True for JSON objects produced by the strict parser (null prototype) and for
 * ordinary object literals. Arrays and class instances are not JSON objects.
 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value);
}

/**
 * Decodes bytes as fatal UTF-8. Invalid byte sequences and isolated UTF-16
 * surrogates produce a `StrictJsonError` instead of U+FFFD replacement.
 */
export function decodeStrictUtf8(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new StrictJsonError(
      "invalid_utf8",
      "The message must be valid UTF-8.",
    );
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0) {
      throw new StrictJsonError(
        "nul_character",
        "NUL characters are not allowed.",
      );
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(index + 1);
      if (low < 0xdc00 || low > 0xdfff) {
        throw new StrictJsonError(
          "isolated_surrogate",
          "Isolated UTF-16 surrogates are not allowed.",
        );
      }
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new StrictJsonError(
        "isolated_surrogate",
        "Isolated UTF-16 surrogates are not allowed.",
      );
    }
  }
  return text;
}

class StrictJsonParser {
  readonly #text: string;
  #index = 0;

  constructor(text: string) {
    this.#text = text;
  }

  parse(): unknown {
    this.#skipWhitespace();
    const value = this.#parseValue(0);
    this.#skipWhitespace();
    if (this.#index !== this.#text.length) {
      throw this.#syntax("Unexpected trailing content.");
    }
    return value;
  }

  #syntax(message: string): StrictJsonError {
    return new StrictJsonError("invalid_json", message);
  }

  #peek(): string | undefined {
    return this.#text[this.#index];
  }

  #skipWhitespace(): void {
    for (;;) {
      const character = this.#peek();
      if (
        character === " " ||
        character === "\t" ||
        character === "\n" ||
        character === "\r"
      ) {
        this.#index += 1;
        continue;
      }
      return;
    }
  }

  #parseValue(depth: number): unknown {
    if (depth > MAX_JSON_NESTING_DEPTH) {
      throw new StrictJsonError(
        "depth_exceeded",
        "The JSON nesting depth limit was exceeded.",
      );
    }
    const character = this.#peek();
    if (character === undefined) {
      throw this.#syntax("Unexpected end of input.");
    }
    if (character === "{") {
      return this.#parseObject(depth);
    }
    if (character === "[") {
      return this.#parseArray(depth);
    }
    if (character === '"') {
      return this.#parseString();
    }
    if (character === "t") {
      return this.#parseKeyword("true", true);
    }
    if (character === "f") {
      return this.#parseKeyword("false", false);
    }
    if (character === "n") {
      return this.#parseKeyword("null", null);
    }
    if (character === "-" || (character >= "0" && character <= "9")) {
      return this.#parseNumber();
    }
    throw this.#syntax("Unexpected token.");
  }

  #parseKeyword(keyword: string, value: unknown): unknown {
    if (this.#text.slice(this.#index, this.#index + keyword.length) !== keyword) {
      throw this.#syntax("Unexpected token.");
    }
    this.#index += keyword.length;
    return value;
  }

  #parseObject(depth: number): Record<string, unknown> {
    this.#index += 1; // {
    const result: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    this.#skipWhitespace();
    if (this.#peek() === "}") {
      this.#index += 1;
      return result;
    }
    for (;;) {
      this.#skipWhitespace();
      if (this.#peek() !== '"') {
        throw this.#syntax("Object keys must be strings.");
      }
      const key = this.#parseString();
      if (UNSAFE_JSON_KEYS.has(key)) {
        throw new StrictJsonError(
          "unsafe_key",
          "An unsafe object key was rejected.",
        );
      }
      if (Object.prototype.hasOwnProperty.call(result, key)) {
        throw new StrictJsonError(
          "duplicate_key",
          "Duplicate object keys are not allowed.",
        );
      }
      this.#skipWhitespace();
      if (this.#peek() !== ":") {
        throw this.#syntax("Expected ':'.");
      }
      this.#index += 1;
      this.#skipWhitespace();
      result[key] = this.#parseValue(depth + 1);
      this.#skipWhitespace();
      const character = this.#peek();
      if (character === ",") {
        this.#index += 1;
        continue;
      }
      if (character === "}") {
        this.#index += 1;
        return result;
      }
      throw this.#syntax("Expected ',' or '}'.");
    }
  }

  #parseArray(depth: number): unknown[] {
    this.#index += 1; // [
    const result: unknown[] = [];
    this.#skipWhitespace();
    if (this.#peek() === "]") {
      this.#index += 1;
      return result;
    }
    for (;;) {
      this.#skipWhitespace();
      result.push(this.#parseValue(depth + 1));
      this.#skipWhitespace();
      const character = this.#peek();
      if (character === ",") {
        this.#index += 1;
        continue;
      }
      if (character === "]") {
        this.#index += 1;
        return result;
      }
      throw this.#syntax("Expected ',' or ']'.");
    }
  }

  #parseString(): string {
    this.#index += 1; // opening quote
    let output = "";
    for (;;) {
      const character = this.#peek();
      if (character === undefined) {
        throw this.#syntax("Unterminated string.");
      }
      if (character === '"') {
        this.#index += 1;
        return output;
      }
      if (character === "\\") {
        this.#index += 1;
        output += this.#parseEscape();
        continue;
      }
      const code = character.charCodeAt(0);
      if (code < 0x20) {
        // Raw NUL and other unescaped control characters are invalid JSON.
        // NUL is called out explicitly because it is also a storage hazard.
        if (code === 0) {
          throw new StrictJsonError(
            "nul_character",
            "NUL characters are not allowed.",
          );
        }
        throw this.#syntax("Unescaped control character.");
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = this.#text[this.#index + 1];
        const lowCode = low === undefined ? 0 : low.charCodeAt(0);
        if (lowCode < 0xdc00 || lowCode > 0xdfff) {
          throw new StrictJsonError(
            "isolated_surrogate",
            "Isolated UTF-16 surrogates are not allowed.",
          );
        }
        output += character;
        output += low;
        this.#index += 2;
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        throw new StrictJsonError(
          "isolated_surrogate",
          "Isolated UTF-16 surrogates are not allowed.",
        );
      }
      output += character;
      this.#index += 1;
    }
  }

  #parseEscape(): string {
    const escape = this.#peek();
    if (escape === undefined) {
      throw this.#syntax("Unterminated escape.");
    }
    this.#index += 1;
    switch (escape) {
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "/":
        return "/";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u": {
        const hex = this.#text.slice(this.#index, this.#index + 4);
        if (!/^[0-9a-fA-F]{4}$/u.test(hex)) {
          throw this.#syntax("Invalid unicode escape.");
        }
        this.#index += 4;
        const code = Number.parseInt(hex, 16);
        if (code === 0) {
          throw new StrictJsonError(
            "nul_character",
            "NUL characters are not allowed.",
          );
        }
        if (code >= 0xd800 && code <= 0xdbff) {
          if (
            this.#text[this.#index] !== "\\" ||
            this.#text[this.#index + 1] !== "u"
          ) {
            throw new StrictJsonError(
              "isolated_surrogate",
              "Isolated UTF-16 surrogates are not allowed.",
            );
          }
          const lowHex = this.#text.slice(this.#index + 2, this.#index + 6);
          if (!/^[0-9a-fA-F]{4}$/u.test(lowHex)) {
            throw new StrictJsonError(
              "isolated_surrogate",
              "Isolated UTF-16 surrogates are not allowed.",
            );
          }
          const low = Number.parseInt(lowHex, 16);
          if (low < 0xdc00 || low > 0xdfff) {
            throw new StrictJsonError(
              "isolated_surrogate",
              "Isolated UTF-16 surrogates are not allowed.",
            );
          }
          this.#index += 6;
          return String.fromCharCode(code, low);
        }
        if (code >= 0xdc00 && code <= 0xdfff) {
          throw new StrictJsonError(
            "isolated_surrogate",
            "Isolated UTF-16 surrogates are not allowed.",
          );
        }
        return String.fromCharCode(code);
      }
      default:
        throw this.#syntax("Invalid escape sequence.");
    }
  }

  #parseNumber(): number {
    const start = this.#index;
    if (this.#peek() === "-") {
      this.#index += 1;
    }
    const first = this.#peek();
    if (first === "0") {
      this.#index += 1;
    } else if (first !== undefined && first >= "1" && first <= "9") {
      this.#index += 1;
      while (this.#isDigit(this.#peek())) {
        this.#index += 1;
      }
    } else {
      throw this.#syntax("Invalid number.");
    }
    if (this.#peek() === ".") {
      this.#index += 1;
      if (!this.#isDigit(this.#peek())) {
        throw this.#syntax("Invalid fraction.");
      }
      while (this.#isDigit(this.#peek())) {
        this.#index += 1;
      }
    }
    const exponent = this.#peek();
    if (exponent === "e" || exponent === "E") {
      this.#index += 1;
      const sign = this.#peek();
      if (sign === "+" || sign === "-") {
        this.#index += 1;
      }
      if (!this.#isDigit(this.#peek())) {
        throw this.#syntax("Invalid exponent.");
      }
      while (this.#isDigit(this.#peek())) {
        this.#index += 1;
      }
    }
    const value = Number(this.#text.slice(start, this.#index));
    if (!Number.isFinite(value)) {
      throw new StrictJsonError(
        "non_finite_number",
        "Non-finite numbers are not allowed.",
      );
    }
    return value;
  }

  #isDigit(character: string | undefined): boolean {
    return character !== undefined && character >= "0" && character <= "9";
  }
}

/**
 * Parses exactly one JSON value from `text`, rejecting BOMs, empty input,
 * duplicate keys, prototype-polluting keys, NUL, isolated surrogates and
 * non-finite numbers.
 */
export function parseStrictJsonText(text: string): unknown {
  if (text.startsWith("\uFEFF")) {
    throw new StrictJsonError(
      "invalid_json",
      "A byte-order mark is not allowed before JSON.",
    );
  }
  if (text.trim().length === 0) {
    throw new StrictJsonError("empty_input", "The message must not be empty.");
  }
  return new StrictJsonParser(text).parse();
}

/**
 * Convenience wrapper for the two transports: fatal UTF-8 decode followed by
 * the strict JSON parser.
 */
export function parseStrictJsonBytes(bytes: Uint8Array): unknown {
  return parseStrictJsonText(decodeStrictUtf8(bytes));
}