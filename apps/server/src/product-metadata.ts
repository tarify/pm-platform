/**
 * Anonymous product metadata for the local production composition root
 * (local service, I142).
 *
 * The installer writes `product.json` next to the application. This module
 * reads it strictly and projects it onto `/healthz` and `/readyz` so a caller
 * can tell which release it is talking to before authenticating.
 *
 * Rules:
 * - `PM_PRODUCT_FILE` overrides the path (deployment/test injection); the
 *   default is `<AppRoot>/product.json`.
 * - A missing, unreadable or malformed manifest yields the explicit
 *   `development` identity. It never invents a Release identity.
 * - No credential, DSN, tenant, project or actor field is read or returned.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Development identity used when no valid release manifest is deployed. */
export const DEVELOPMENT_PRODUCT = "development" as const;
export const DEVELOPMENT_PRODUCT_VERSION = "0.0.0-dev";
export const DEVELOPMENT_SOURCE_COMMIT = "development";
export const DEVELOPMENT_API_CONTRACT_VERSION = 1;

/** Anonymous identity projected onto health and readiness. */
export interface ProductMetadata {
  readonly product: "pm-platform" | "development";
  readonly productVersion: string;
  readonly sourceCommit: string;
  readonly apiContractVersion: number;
}

/** The development fallback; frozen so a caller cannot mutate it. */
export const DEVELOPMENT_METADATA: ProductMetadata = {
  product: DEVELOPMENT_PRODUCT,
  productVersion: DEVELOPMENT_PRODUCT_VERSION,
  sourceCommit: DEVELOPMENT_SOURCE_COMMIT,
  apiContractVersion: DEVELOPMENT_API_CONTRACT_VERSION,
};

/** Default manifest location: `<AppRoot>/product.json` under the state dir. */
export function resolveProductFile(env: NodeJS.ProcessEnv): string {
  const configured = env["PM_PRODUCT_FILE"];
  if (configured !== undefined && configured.trim().length > 0) {
    return configured.trim();
  }
  const stateDir =
    env["PM_STATE_DIR"] ??
    (env["LOCALAPPDATA"] === undefined
      ? ""
      : join(env["LOCALAPPDATA"], "PM Platform"));
  return stateDir.length === 0
    ? join("app", "product.json")
    : join(stateDir, "app", "product.json");
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Parses a manifest's JSON text.
 *
 * Strict by design: `product` must be exactly `pm-platform`, the version and
 * commit must be non-empty strings and `apiContractVersion` must be a positive
 * integer. Anything else is `null`, and the caller uses the development
 * identity rather than a guessed Release identity.
 */
export function parseProductMetadata(text: string): ProductMetadata | null {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record["product"] !== "pm-platform") {
    return null;
  }
  const productVersion = nonEmptyString(record["productVersion"]);
  const sourceCommit = nonEmptyString(record["sourceCommit"]);
  const rawContract = record["apiContractVersion"];
  if (
    productVersion === null ||
    sourceCommit === null ||
    typeof rawContract !== "number" ||
    !Number.isSafeInteger(rawContract) ||
    rawContract <= 0
  ) {
    return null;
  }
  return {
    product: "pm-platform",
    productVersion,
    sourceCommit,
    apiContractVersion: rawContract,
  };
}

/**
 * Reads the deployed manifest, falling back to the development identity.
 *
 * The fallback is a deliberate, visible value — never a fabricated release
 * version — so a caller can tell a development deployment from a packaged one.
 */
export function readProductMetadata(
  env: NodeJS.ProcessEnv = process.env,
): ProductMetadata {
  const file = resolveProductFile(env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return DEVELOPMENT_METADATA;
  }
  return parseProductMetadata(text) ?? DEVELOPMENT_METADATA;
}

/** The anonymous health/ready fields shared by both endpoints. */
export function productMetadataFields(
  metadata: ProductMetadata,
): {
  readonly product: "pm-platform" | "development";
  readonly productVersion: string;
  readonly sourceCommit: string;
  readonly apiContractVersion: number;
} {
  return {
    product: metadata.product,
    productVersion: metadata.productVersion,
    sourceCommit: metadata.sourceCommit,
    apiContractVersion: metadata.apiContractVersion,
  };
}
