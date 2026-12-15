import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  DEFAULT_SKIP_DIRECTORIES,
  lineNumberAt,
  makeDiagnostic,
  relativePosix,
  stripComments,
  walkFiles,
} from "./util.mts";
import type { Diagnostic } from "./util.mts";

const MAX_SCANNED_BYTES = 1024 * 1024;
const SENSITIVE_KEY_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".pfx",
  ".p12",
  ".jks",
  ".keystore",
  ".ppk",
]);
const SENSITIVE_KEY_BASENAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);
const AI_PROJECT_DIRECTORY_PATTERN = /\.ai-project(?=["'`\/\\]|\s|$)/gu;
/** Built from fragments so this scanner does not flag its own source file. */
const PRIVATE_KEY_PATTERN = new RegExp(
  ["-----BEGIN ", "(?:[A-Z0-9]+ )?", "PRIVATE KEY-----"].join(""),
  "u",
);
const WRITE_API_PATTERN =
  /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|truncate|truncateSync|chmod|chmodSync|open|openSync)\b/u;
const PRODUCTION_SOURCE_PATTERN =
  /^(?:packages|apps|plugins)\/[^/]+\/src\/.+\.(?:ts|mts|tsx|cts)$/u;
const TEST_SOURCE_PATTERN = /\.(?:test|spec)\.(?:ts|mts|tsx|cts)$/u;
const DECLARATION_SOURCE_PATTERN = /\.d\.[cm]?ts$/u;

export interface SensitiveStats {
  readonly walkedFiles: number;
  readonly contentScanned: number;
  readonly skippedFiles: number;
}

export interface SensitiveResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly stats: SensitiveStats;
}

interface ScannableText {
  readonly text?: string;
}

function isEnvironmentFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === ".env" || (lower.startsWith(".env.") && lower !== ".env.example")
  );
}

function isSensitiveKeyFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    SENSITIVE_KEY_EXTENSIONS.has(extname(lower)) ||
    SENSITIVE_KEY_BASENAMES.has(lower)
  );
}

function isProductionSource(relativePath: string): boolean {
  return (
    PRODUCTION_SOURCE_PATTERN.test(relativePath) &&
    !TEST_SOURCE_PATTERN.test(relativePath) &&
    !DECLARATION_SOURCE_PATTERN.test(relativePath)
  );
}

function readScannableText(absolutePath: string): ScannableText {
  try {
    const stats = statSync(absolutePath);
    if (stats.size > MAX_SCANNED_BYTES) {
      return {};
    }
    const buffer = readFileSync(absolutePath);
    if (buffer.includes(0)) {
      return {};
    }
    return { text: buffer.toString("utf8") };
  } catch {
    return {};
  }
}

function findAiProjectWrites(text: string): readonly number[] {
  const stripped = stripComments(text);
  const indexes: number[] = [];
  for (const match of stripped.matchAll(AI_PROJECT_DIRECTORY_PATTERN)) {
    const index = match.index;
    if (index === undefined) {
      continue;
    }
    const start = Math.max(0, index - 400);
    const end = Math.min(stripped.length, index + 400);
    const window = stripped.slice(start, end);
    if (WRITE_API_PATTERN.test(window)) {
      indexes.push(index);
    }
  }
  return indexes;
}

export function runSensitiveChecks(root: string): SensitiveResult {
  const diagnostics: Diagnostic[] = [];
  const files = walkFiles(root, {
    skipDirectoryNames: DEFAULT_SKIP_DIRECTORIES,
    skipRelativePrefixes: ["tests/contract/fixtures"],
  });
  let contentScanned = 0;
  let skippedFiles = 0;

  for (const absolutePath of files) {
    const relativePath = relativePosix(root, absolutePath);
    const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);

    if (isEnvironmentFile(name)) {
      diagnostics.push(
        makeDiagnostic(
          "sensitive-env-file",
          "Environment files must not be committed; only .env.example is allowed.",
          relativePath,
        ),
      );
    }
    if (isSensitiveKeyFile(name)) {
      diagnostics.push(
        makeDiagnostic(
          "sensitive-key-file",
          "Private key or keystore files must not be committed.",
          relativePath,
        ),
      );
    }

    const scannable = readScannableText(absolutePath);
    const text = scannable.text;
    if (text === undefined) {
      skippedFiles += 1;
      continue;
    }
    contentScanned += 1;

    const keyMatch = PRIVATE_KEY_PATTERN.exec(text);
    if (keyMatch !== null) {
      diagnostics.push(
        makeDiagnostic(
          "sensitive-private-key",
          "File contains a PEM private-key block; remove and rotate the key without printing it.",
          relativePath,
          lineNumberAt(text, keyMatch.index),
        ),
      );
    }

    if (isProductionSource(relativePath)) {
      for (const index of findAiProjectWrites(text)) {
        diagnostics.push(
          makeDiagnostic(
            "pm-write-boundary",
            "Production source appears to write to .ai-project. PM metadata is owned exclusively by the PM service, not repository code.",
            relativePath,
            lineNumberAt(text, index),
          ),
        );
      }
    }
  }

  return {
    diagnostics,
    stats: {
      walkedFiles: files.length,
      contentScanned,
      skippedFiles,
    },
  };
}