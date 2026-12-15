import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEVELOPMENT_API_CONTRACT_VERSION,
  DEVELOPMENT_METADATA,
  DEVELOPMENT_PRODUCT_VERSION,
  DEVELOPMENT_SOURCE_COMMIT,
  parseProductMetadata,
  productMetadataFields,
  readProductMetadata,
  resolveProductFile,
} from "./product-metadata.js";

const temporaryDirectories: string[] = [];

async function makeManifest(text: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pm-product-metadata-"));
  temporaryDirectories.push(directory);
  const file = join(directory, "product.json");
  await writeFile(file, text, "utf8");
  return file;
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("I142 anonymous product metadata", () => {
  it("uses explicit development values when no manifest is deployed", () => {
    const metadata = readProductMetadata({
      PM_PRODUCT_FILE: join(tmpdir(), "pm-platform-no-such-product.json"),
    });
    expect(metadata).toEqual(DEVELOPMENT_METADATA);
    expect(metadata.product).toBe("development");
    expect(metadata.productVersion).toBe(DEVELOPMENT_PRODUCT_VERSION);
    expect(metadata.sourceCommit).toBe(DEVELOPMENT_SOURCE_COMMIT);
    expect(metadata.apiContractVersion).toBe(
      DEVELOPMENT_API_CONTRACT_VERSION,
    );
  });

  it("reads a valid release manifest", async () => {
    const file = await makeManifest(
      JSON.stringify({
        product: "pm-platform",
        productVersion: "0.12.0",
        sourceCommit: "0123456789abcdef",
        apiContractVersion: 1,
        schemaVersion: 12,
      }),
    );
    expect(readProductMetadata({ PM_PRODUCT_FILE: file })).toEqual({
      product: "pm-platform",
      productVersion: "0.12.0",
      sourceCommit: "0123456789abcdef",
      apiContractVersion: 1,
    });
  });

  it.each([
    ["not JSON", "{not json"],
    ["not an object", "[]"],
    ["wrong product", JSON.stringify({ product: "other" })],
    [
      "missing version",
      JSON.stringify({
        product: "pm-platform",
        sourceCommit: "abc",
        apiContractVersion: 1,
      }),
    ],
    [
      "empty commit",
      JSON.stringify({
        product: "pm-platform",
        productVersion: "1.0.0",
        sourceCommit: "   ",
        apiContractVersion: 1,
      }),
    ],
    [
      "zero contract version",
      JSON.stringify({
        product: "pm-platform",
        productVersion: "1.0.0",
        sourceCommit: "abc",
        apiContractVersion: 0,
      }),
    ],
    [
      "string contract version",
      JSON.stringify({
        product: "pm-platform",
        productVersion: "1.0.0",
        sourceCommit: "abc",
        apiContractVersion: "1",
      }),
    ],
    [
      "fractional contract version",
      JSON.stringify({
        product: "pm-platform",
        productVersion: "1.0.0",
        sourceCommit: "abc",
        apiContractVersion: 1.5,
      }),
    ],
  ])("rejects a %s manifest without inventing a release identity", async (_label, text) => {
    expect(parseProductMetadata(text)).toBeNull();
    const file = await makeManifest(text);
    expect(readProductMetadata({ PM_PRODUCT_FILE: file })).toEqual(
      DEVELOPMENT_METADATA,
    );
  });

  it("resolves the manifest beside the application by default", () => {
    expect(
      resolveProductFile({ PM_STATE_DIR: "C:\\state" }),
    ).toBe(join("C:\\state", "app", "product.json"));
    expect(
      resolveProductFile({ LOCALAPPDATA: "C:\\Users\\t\\AppData\\Local" }),
    ).toBe(join("C:\\Users\\t\\AppData\\Local", "PM Platform", "app", "product.json"));
    expect(
      resolveProductFile({ PM_PRODUCT_FILE: "  C:\\injected\\product.json  " }),
    ).toBe("C:\\injected\\product.json");
  });

  it("projects only the anonymous fields", () => {
    const fields = productMetadataFields(DEVELOPMENT_METADATA);
    expect(Object.keys(fields).sort()).toEqual([
      "apiContractVersion",
      "product",
      "productVersion",
      "sourceCommit",
    ]);
    expect(JSON.stringify(fields)).not.toMatch(
      /tenant|projectId|actor|credential|cookie|postgresql:/iu,
    );
  });
});
