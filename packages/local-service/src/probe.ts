/**
 * Bounded, secret-free probes of the local PM service (local service).
 *
 * `/healthz` answers process health; `/readyz` answers database/schema
 * readiness. Both carry the same anonymous product metadata and neither is
 * authenticated, so probing them never reads a credential.
 */
import { isRecord } from "@pm-platform/local-config";

/** Anonymous product metadata projected by health/ready. */
export interface ServiceMetadata {
  readonly product: "pm-platform" | "development" | null;
  readonly productVersion: string | null;
  readonly sourceCommit: string | null;
  readonly apiContractVersion: number | null;
}

export const EMPTY_METADATA: ServiceMetadata = {
  product: null,
  productVersion: null,
  sourceCommit: null,
  apiContractVersion: null,
};

export interface HealthProbe {
  readonly ok: boolean;
  /** True when any HTTP answer was received, even an error status. */
  readonly reachable: boolean;
  readonly metadata: ServiceMetadata;
}

export interface ReadyProbe {
  readonly ok: boolean;
  /** True when any HTTP answer was received, even a 503. */
  readonly reachable: boolean;
  readonly schemaVersion: number | null;
  readonly metadata: ServiceMetadata;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Reads the anonymous metadata block without trusting any other field. */
export function readMetadata(value: unknown): ServiceMetadata {
  if (!isRecord(value)) {
    return EMPTY_METADATA;
  }
  const record = value;
  const rawProduct = record["product"];
  const product =
    rawProduct === "pm-platform" || rawProduct === "development"
      ? rawProduct
      : null;
  const rawContract = record["apiContractVersion"];
  return {
    product,
    productVersion: nonEmptyString(record["productVersion"]),
    sourceCommit: nonEmptyString(record["sourceCommit"]),
    apiContractVersion:
      typeof rawContract === "number" && Number.isSafeInteger(rawContract)
        ? rawContract
        : null,
  };
}

interface HttpAnswer {
  readonly answered: boolean;
  readonly body: unknown;
}

async function readJson(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<HttpAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        // Never reuse a pooled connection. The probe asks "who answers *now*",
        // and during startup a different program can hold the port: a kept-alive
        // socket from before the service bound would keep reporting that other
        // program's answer forever, because polling every 500ms never lets the
        // pool expire it.
        connection: "close",
      },
      signal: controller.signal,
      redirect: "error",
    });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    return { answered: true, body };
  } catch {
    // Connection refused, abort or a malformed response: no answer.
    return { answered: false, body: undefined };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes `/healthz`; any failure is `ok: false`, never a thrown error.
 *
 * `reachable` reports that *some* HTTP server answered on the loopback origin,
 * which is how a port conflict is told apart from a stopped service.
 */
export async function probeHealth(
  origin: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<HealthProbe> {
  const answer = await readJson(fetchImpl, `${origin}/healthz`, timeoutMs);
  if (!isRecord(answer.body) || answer.body["status"] !== "ok") {
    return {
      ok: false,
      reachable: answer.answered,
      metadata: EMPTY_METADATA,
    };
  }
  return { ok: true, reachable: true, metadata: readMetadata(answer.body) };
}

/** Probes `/readyz`; a 503 answer is reachable but not ready. */
export async function probeReady(
  origin: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ReadyProbe> {
  const answer = await readJson(fetchImpl, `${origin}/readyz`, timeoutMs);
  if (!isRecord(answer.body)) {
    return {
      ok: false,
      reachable: answer.answered,
      schemaVersion: null,
      metadata: EMPTY_METADATA,
    };
  }
  const record = answer.body;
  const rawSchema = record["schemaVersion"];
  return {
    ok: record["status"] === "ready",
    reachable: true,
    schemaVersion:
      typeof rawSchema === "number" && Number.isSafeInteger(rawSchema)
        ? rawSchema
        : null,
    metadata: readMetadata(record),
  };
}

/** True when the anonymous health answer identifies a PM platform server. */
export function isPmPlatformAnswer(metadata: ServiceMetadata): boolean {
  return metadata.product === "pm-platform";
}
