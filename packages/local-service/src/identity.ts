/**
 * Managed-local identity and single-instance lock reading (local service).
 *
 * Both files are non-secret deployment artifacts. This module only reads them:
 * a lock is never deleted, rewritten or "repaired", because doing so could let a
 * second server start while the first one is still running.
 */
import { readFile } from "node:fs/promises";
import { isRecord } from "@pm-platform/local-config";

/** Anonymous build identity deployed next to the application. */
export interface ProductIdentity {
  readonly product: "pm-platform";
  readonly productVersion: string;
  readonly sourceCommit: string;
  readonly apiContractVersion: number;
  readonly schemaVersion: number | null;
}

export type ProductFileRead =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ok"; readonly identity: ProductIdentity };

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Reads `product.json` strictly.
 *
 * A file that exists but does not carry the expected release identity is
 * `invalid`, not `absent`: a tampered or half-written manifest must degrade the
 * service rather than silently fall back to development values.
 */
export async function readProductFile(
  filePath: string,
): Promise<ProductFileRead> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    return code === "ENOENT" ? { kind: "absent" } : { kind: "invalid" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { kind: "invalid" };
  }
  if (!isRecord(value)) {
    return { kind: "invalid" };
  }
  const record = value;
  if (record["product"] !== "pm-platform") {
    return { kind: "invalid" };
  }
  const productVersion = nonEmpty(record["productVersion"]);
  const sourceCommit = nonEmpty(record["sourceCommit"]);
  const rawContract = record["apiContractVersion"];
  const rawSchema = record["schemaVersion"];
  if (
    productVersion === null ||
    sourceCommit === null ||
    typeof rawContract !== "number" ||
    !Number.isSafeInteger(rawContract) ||
    rawContract <= 0
  ) {
    return { kind: "invalid" };
  }
  return {
    kind: "ok",
    identity: {
      product: "pm-platform",
      productVersion,
      sourceCommit,
      apiContractVersion: rawContract,
      schemaVersion:
        typeof rawSchema === "number" && Number.isSafeInteger(rawSchema)
          ? rawSchema
          : null,
    },
  };
}

/** One parsed `server.lock`; `unparseable` is a distinct, non-fatal outcome. */
export type LockRead =
  | { readonly kind: "absent" }
  | { readonly kind: "unparseable" }
  | {
      readonly kind: "ok";
      readonly pid: number;
      readonly startedAt: string | null;
    };

/** Reads `{pid, startedAt}` without ever writing the file back. */
export async function readLockFile(filePath: string): Promise<LockRead> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    return code === "ENOENT" ? { kind: "absent" } : { kind: "unparseable" };
  }
  if (text.trim().length === 0) {
    return { kind: "unparseable" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { kind: "unparseable" };
  }
  if (!isRecord(value)) {
    return { kind: "unparseable" };
  }
  const record = value;
  const pid = record["pid"];
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return { kind: "unparseable" };
  }
  const startedAt = record["startedAt"];
  return {
    kind: "ok",
    pid,
    startedAt: typeof startedAt === "string" ? startedAt : null,
  };
}

/** True when the OS still knows this PID (EPERM also counts as alive). */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    );
  }
}
