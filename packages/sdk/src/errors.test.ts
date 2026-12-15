import { describe, expect, it } from "vitest";
import { createPmClient, PmApiError } from "./index.js";
import type { SdkFetch } from "./index.js";

const BASE = "https://pm.test";

function textFetch(status: number, text: string): SdkFetch {
  return () =>
    Promise.resolve({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      text: () => Promise.resolve(text),
    });
}

function jsonFetch(status: number, body: unknown): SdkFetch {
  return textFetch(status, JSON.stringify(body));
}

function clientWith(fetchImpl: SdkFetch) {
  return createPmClient({ baseUrl: BASE, fetchImpl });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the SDK call to reject.");
}

function asApiError(value: unknown): PmApiError {
  expect(value).toBeInstanceOf(PmApiError);
  if (!(value instanceof PmApiError)) {
    throw new Error("Expected a PmApiError.");
  }
  return value;
}

describe("PmApiError", () => {
  it("constructs with explicit metadata and defaults", () => {
    const error = new PmApiError({
      status: 409,
      code: "REVISION_CONFLICT",
      message: "Revision conflict.",
      field: "expectedRevision",
      requestId: "req-1",
      retryable: false,
      expectedRevision: 3,
      actualRevision: 5,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("PmApiError");
    expect(error.message).toBe("Revision conflict.");
    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.field).toBe("expectedRevision");
    expect(error.requestId).toBe("req-1");
    expect(error.retryable).toBe(false);
    expect(error.expectedRevision).toBe(3);
    expect(error.actualRevision).toBe(5);

    const minimal = new PmApiError({
      status: 500,
      code: "STORAGE_FAILURE",
      message: "Internal failure.",
    });
    expect(minimal.field).toBeNull();
    expect(minimal.requestId).toBeNull();
    expect(minimal.retryable).toBe(false);
    expect(minimal.expectedRevision).toBeUndefined();
    expect(minimal.actualRevision).toBeUndefined();
    expect(minimal.conflicts).toBeUndefined();
  });

  it("maps entity conflict details from the error envelope", async () => {
    const error = asApiError(
      await rejection(
        clientWith(
          jsonFetch(409, {
            error: {
              code: "REVISION_CONFLICT",
              message: "Entity changed since it was read.",
              requestId: "req-409",
              retryable: false,
              conflicts: [
                {
                  entityType: "item",
                  entityId: "I1",
                  expectedVersion: 3,
                  actualVersion: 4,
                },
                {
                  entityType: "brief",
                  entityId: "B1",
                  expectedVersion: 2,
                  actualVersion: null,
                },
                { entityType: "item" },
              ],
            },
          }),
        ).getProject("P1"),
      ),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.conflicts).toEqual([
      { entityType: "item", entityId: "I1", expectedVersion: 3, actualVersion: 4 },
      { entityType: "brief", entityId: "B1", expectedVersion: 2, actualVersion: null },
    ]);
  });

  it("maps a structured 401 without inventing fields", async () => {
    const error = asApiError(
      await rejection(
        clientWith(
          jsonFetch(401, {
            error: {
              code: "UNAUTHENTICATED",
              message: "Authentication is required.",
              requestId: "req-401",
              retryable: false,
            },
          }),
        ).getProject("P1"),
      ),
    );

    expect(error.status).toBe(401);
    expect(error.code).toBe("UNAUTHENTICATED");
    expect(error.message).toBe("Authentication is required.");
    expect(error.field).toBeNull();
    expect(error.requestId).toBe("req-401");
    expect(error.retryable).toBe(false);
    expect(error.expectedRevision).toBeUndefined();
    expect(error.actualRevision).toBeUndefined();
  });

  it("keeps revision metadata on a 409 conflict", async () => {
    const error = asApiError(
      await rejection(
        clientWith(
          jsonFetch(409, {
            error: {
              code: "REVISION_CONFLICT",
              message: "The project revision has changed.",
              field: "expectedRevision",
              requestId: "req-409",
              retryable: false,
              expectedRevision: 3,
              actualRevision: 5,
            },
          }),
        ).updateProject("P1", {
          expectedRevision: 3,
          idempotencyKey: "idem-conflict",
          name: "Renamed",
        }),
      ),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(error.field).toBe("expectedRevision");
    expect(error.requestId).toBe("req-409");
    expect(error.expectedRevision).toBe(3);
    expect(error.actualRevision).toBe(5);
  });

  it("preserves unknown error codes as strings", async () => {
    const error = asApiError(
      await rejection(
        clientWith(
          jsonFetch(409, {
            error: {
              code: "FUTURE_DOMAIN_CONFLICT",
              message: "A future conflict.",
              requestId: "req-future",
              retryable: false,
            },
          }),
        ).getProject("P1"),
      ),
    );

    expect(error.code).toBe("FUTURE_DOMAIN_CONFLICT");
    expect(typeof error.code).toBe("string");
  });

  it("reads retryable from the structured 500 response", async () => {
    const error = asApiError(
      await rejection(
        clientWith(
          jsonFetch(500, {
            error: {
              code: "STORAGE_FAILURE",
              message: "Storage is temporarily unavailable.",
              requestId: "req-500",
              retryable: true,
            },
          }),
        ).getProject("P1"),
      ),
    );

    expect(error.status).toBe(500);
    expect(error.retryable).toBe(true);
  });

  it("does not expose a non-JSON error body", async () => {
    const rawBody =
      "<html><body>select * from secrets where token = 'abc'</body></html>";
    const error = asApiError(
      await rejection(clientWith(textFetch(502, rawBody)).getProject("P1")),
    );

    expect(error.status).toBe(502);
    expect(error.code).toBe("INVALID_RESPONSE");
    expect(error.field).toBeNull();
    expect(error.requestId).toBeNull();
    expect(error.retryable).toBe(false);
    expect(error.message).not.toContain("select");
    expect(error.message).not.toContain("token");
    expect(error.message).not.toContain("<html>");
    expect(JSON.stringify(error)).not.toContain("select");
    expect(JSON.stringify(error)).not.toContain("abc");
  });

  it("does not expose a malformed JSON error body", async () => {
    const error = asApiError(
      await rejection(
        clientWith(textFetch(500, '{"error": {"code": "BROKEN"')).getProject(
          "P1",
        ),
      ),
    );

    expect(error.code).toBe("INVALID_RESPONSE");
    expect(error.message).not.toContain("BROKEN");
  });

  it("does not expose an unstructured JSON error body", async () => {
    const error = asApiError(
      await rejection(
        clientWith(
          jsonFetch(500, { detail: "internal path /srv/secret/db" }),
        ).getProject("P1"),
      ),
    );

    expect(error.code).toBe("INVALID_RESPONSE");
    expect(error.message).not.toContain("internal path");
    expect(error.message).not.toContain("secret");
  });

  it("keeps a safe structured message but no raw body on unknown shape", async () => {
    const error = asApiError(
      await rejection(
        clientWith(
          jsonFetch(400, { error: { message: "Field is invalid." } }),
        ).getProject("P1"),
      ),
    );

    expect(error.status).toBe(400);
    expect(error.code).toBe("INVALID_RESPONSE");
    expect(error.message).toBe("Field is invalid.");
  });

  it("maps a malformed success body to INVALID_RESPONSE", async () => {
    const error = asApiError(
      await rejection(
        clientWith(textFetch(200, "not json at all")).getProject("P1"),
      ),
    );

    expect(error.status).toBe(200);
    expect(error.code).toBe("INVALID_RESPONSE");
    expect(error.message).not.toContain("not json at all");
  });

  it("maps an empty success body to INVALID_RESPONSE", async () => {
    const error = asApiError(
      await rejection(clientWith(textFetch(200, "")).getProject("P1")),
    );

    expect(error.code).toBe("INVALID_RESPONSE");
  });

  it("propagates network failures unchanged", async () => {
    const failure = new Error("ECONNRESET");
    const client = clientWith(() => Promise.reject(failure));

    const error = await rejection(client.getProject("P1"));

    expect(error).toBe(failure);
    expect(error).not.toBeInstanceOf(PmApiError);
  });
});