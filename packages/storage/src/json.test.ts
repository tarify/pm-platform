import { describe, expect, it } from "vitest";
import { StorageError } from "./errors.js";
import {
  assertNoSensitiveKeys,
  canonicalJson,
  computeRequestHash,
  isSensitiveKey,
  parseJsonColumn,
  parseJsonObjectColumn,
  redactErrorSummary,
  validateJsonObject,
} from "./json.js";

function expectStorageError(
  action: () => unknown,
  code: string,
): StorageError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(StorageError);
    if (!(error instanceof StorageError)) {
      throw error;
    }
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error("Expected the action to throw a StorageError.");
}

describe("canonicalJson", () => {
  it("sorts object keys recursively and preserves array order", () => {
    expect(
      canonicalJson({ b: 2, a: [{ d: 4, c: 3 }, 1] }),
    ).toBe('{"a":[{"c":3,"d":4},1],"b":2}');
  });

  it("is independent of object insertion order", () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(
      canonicalJson({ a: 1, b: 2 }),
    );
  });

  it("escapes strings and normalizes negative zero", () => {
    expect(canonicalJson({ text: 'a"b\n', zero: -0 })).toBe(
      '{"text":"a\\"b\\n","zero":0}',
    );
  });

  it("rejects undefined, bigint, functions, symbols and non-finite numbers", () => {
    for (const value of [
      undefined,
      BigInt(1),
      () => undefined,
      Symbol("x"),
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expectStorageError(() => canonicalJson({ value }), "INVALID_WRITE");
    }
  });

  it("rejects class instances, dates and maps", () => {
    expectStorageError(
      () => canonicalJson({ value: new Date() }),
      "INVALID_WRITE",
    );
    expectStorageError(
      () => canonicalJson({ value: new Map() }),
      "INVALID_WRITE",
    );
    class Example {
      readonly value = 1;
    }
    expectStorageError(
      () => canonicalJson({ value: new Example() }),
      "INVALID_WRITE",
    );
  });

  it("rejects circular references", () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const error = expectStorageError(
      () => canonicalJson(circular),
      "INVALID_WRITE",
    );
    expect(error.message).toContain("circular");
  });

  it("rejects nesting beyond the supported depth", () => {
    let value: unknown = "leaf";
    for (let index = 0; index < 70; index += 1) {
      value = [value];
    }
    expectStorageError(() => canonicalJson(value), "INVALID_WRITE");
  });
});

describe("computeRequestHash", () => {
  it("hashes canonical bytes with a known SHA-256 vector", () => {
    expect(computeRequestHash({ b: [2], a: 1 })).toBe(
      "0855bfc20eb6cfaa4be7d6b510c63dd22997718bddadcb1a4915cec3a16145b9",
    );
  });

  it("changes when business payload changes but not for key order", () => {
    const first = computeRequestHash({ a: 1, b: 2 });
    expect(computeRequestHash({ b: 2, a: 1 })).toBe(first);
    expect(computeRequestHash({ a: 1, b: 3 })).not.toBe(first);
  });
});

describe("sensitive keys", () => {
  it("detects normalized credential key names", () => {
    for (const key of [
      "token",
      "access_token",
      "privateKey",
      "private_key",
      "API-Key",
      "authorization",
      "password",
      "passwd",
      "clientSecret",
      "credentials",
    ]) {
      expect(isSensitiveKey(key)).toBe(true);
    }
    for (const key of ["authSubject", "statement", "blockReason", "title"]) {
      expect(isSensitiveKey(key)).toBe(false);
    }
  });

  it("finds sensitive keys in nested objects and arrays without echoing values", () => {
    const error = expectStorageError(
      () =>
        assertNoSensitiveKeys(
          { nested: [{ safe: "visible", secret: "super-secret-value" }] },
          "outbox.payload",
        ),
      "INVALID_WRITE",
    );
    expect(error.message).toContain("credential-like");
    expect(error.message).not.toContain("super-secret-value");
    expect(error.message).not.toContain("secret");
    expect(error.message).not.toContain("nested");
  });
});

describe("parseJsonColumn", () => {
  it("accepts decoded JSON and text JSON", () => {
    expect(parseJsonColumn({ a: 1 }, "field")).toEqual({ a: 1 });
    expect(parseJsonColumn('{"a":1}', "field")).toEqual({ a: 1 });
  });

  it("deep-copies validated JSON to prevent later caller mutation", () => {
    const source = { nested: { value: "before" } };
    const validated = validateJsonObject(source, "data");
    source.nested.value = "after";
    expect(validated).toEqual({ nested: { value: "before" } });
  });

  it("rejects invalid text JSON and non-object values for object columns", () => {
    expectStorageError(
      () => parseJsonColumn("{", "field"),
      "STORAGE_FAILURE",
    );
    expectStorageError(
      () => parseJsonObjectColumn([1, 2], "field"),
      "STORAGE_FAILURE",
    );
  });
});

describe("redactErrorSummary", () => {
  it("redacts bearer tokens and key/value credential pairs", () => {
    const summary = redactErrorSummary(
      "request failed token=abc123 password: hunter2",
    );
    expect(summary).not.toContain("abc123");
    expect(summary).not.toContain("hunter2");
    expect(summary).toContain("[REDACTED]");
  });

  it("discards the whole summary for Authorization and Cookie headers", () => {
    const summaries = [
      "Authorization: Basic dXNlcjpwYXNzd29yZA==",
      "Proxy-Authorization: Bearer abc.def.ghi",
      "AUTHORIZATION: Digest dXNlcjpwYXNzd29yZA==",
      "authorization: Negotiate YWJjZGVm",
      "Set-Cookie: session=super-cookie-value; HttpOnly",
      "Cookie: session=super-cookie-value",
      '"Authorization": "Basic dXNlcjpwYXNzd29yZA=="',
      '{"Set-Cookie":"session=super-cookie-value"}',
    ];
    for (const summary of summaries) {
      const redacted = redactErrorSummary(summary);
      expect(redacted).toBe("[REDACTED CREDENTIAL ERROR]");
      expect(redacted).not.toContain("dXNlcjpwYXNzd29yZA==");
      expect(redacted).not.toContain("super-cookie-value");
      expect(redacted).not.toContain("YWJjZGVm");
    }
  });

  it("redacts JSON-shaped credential fields and truncates long summaries", () => {
    const summary = redactErrorSummary(
      `{"secret":"shh","note":"${"x".repeat(3000)}"}`,
    );
    expect(summary).not.toContain("shh");
    expect(summary.length).toBeLessThanOrEqual(2000);
  });

  it("discards the whole summary for provider tokens and JWTs", () => {
    const secrets = [
      // Fake GitHub classic token: `ghp_` plus 36 body characters.
      "ghp_FAKEfakeFAKEfakeFAKEfakeFAKEfake1234",
      // Fake GitHub fine-grained token: `github_pat_` plus a long body.
      "github_pat_FAKEfake_1234567890FAKEfake_abcdef",
      // Fake AWS access key id: `AKIA` plus 16 uppercase alphanumerics.
      "AKIAFAKEFAKEFAKE1234",
      // Fake signed JWT using the usual `eyJ` header prefix.
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.FAKEsignatureFAKEsignature",
      // Fake generic base64url triple without the `eyJ` header prefix.
      "QWxhZGRpbjpvcGVuIHNlc2FtZQ.c2Vjb25kLXNlZ21lbnQtdmFsdWU.dGhpcmQtc2VnbWVudC12YWx1ZQ",
    ];
    for (const secret of secrets) {
      const redacted = redactErrorSummary(`provider call failed: ${secret}`);
      expect(redacted).toBe("[REDACTED CREDENTIAL ERROR]");
      expect(redacted).not.toContain(secret);
    }
  });

  it("discards the whole summary for credentials in URL userinfo", () => {
    const summaries = [
      "clone failed for https://x-access-token:FAKEt0kenValue@github.com/acme/widgets.git",
      "fetch failed for https://user:FAKEpassword123@git.example.com/acme/widgets.git",
      "push failed for https://FAKEtoken1234567890abcdef@github.com/acme/widgets.git",
    ];
    const secrets = [
      "FAKEt0kenValue",
      "FAKEpassword123",
      "FAKEtoken1234567890abcdef",
    ];
    for (const summary of summaries) {
      const redacted = redactErrorSummary(summary);
      expect(redacted).toBe("[REDACTED CREDENTIAL ERROR]");
      for (const secret of secrets) {
        expect(redacted).not.toContain(secret);
      }
    }
  });

  it("preserves ordinary URLs, identifiers and error prose", () => {
    for (const summary of [
      "push rejected: https://github.com/acme/widgets",
      "fatal: repository 'https://github.com/acme/widgets.git/' not found",
      "proxy https://github.com:443/acme/widgets refused the connection",
      "owner@example.com rejected the push",
      "git clone failed after 3 attempts (ref 49fd1a2)",
      "commit 0123456789abcdef is not on the release branch",
      "expected src/json.test.ts to compile",
      "token refresh failed without credentials",
      "build 1.2.3 failed on win32",
    ]) {
      expect(redactErrorSummary(summary)).toBe(summary);
    }
  });

  it("does not treat short look-alikes as credentials", () => {
    for (const summary of [
      "documented prefixes ghp_ and github_pat_ are not secrets",
      "short sha abc.def.ghi",
      "sparse version 1.2.3",
      "AKIASAMPLE",
    ]) {
      expect(redactErrorSummary(summary)).toBe(summary);
    }
  });

  it("detects a JWT surrounded by ordinary punctuation", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.FAKEsignatureFAKEsignature";
    for (const summary of [
      `invalid JWT ${jwt}.`,
      `invalid JWT "${jwt}", rejected`,
      `invalid JWT (${jwt})`,
    ]) {
      const redacted = redactErrorSummary(summary);
      expect(redacted).toBe("[REDACTED CREDENTIAL ERROR]");
      expect(redacted).not.toContain(jwt);
    }
  });
});