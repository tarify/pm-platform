/** Explicit one-shot legacy snapshot import for the local production database. */
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { StorageError } from "@pm-platform/storage";
import {
  LocalConfigurationError,
  readLocalProductionConfig,
} from "./local-config.js";
import { createLocalProductionRuntime } from "./local-production.js";
import type { LocalProductionRuntime } from "./local-production.js";

const MAX_LEGACY_FILE_BYTES = 1_048_576;

function parseArguments(): {
  readonly projectId: string;
  readonly expectedRevision: number;
  readonly snapshotPath: string;
  readonly idempotencyKey: string;
} {
  const args = process.argv.slice(2);
  if (args.length < 3 || args.length > 4) {
    throw new LocalConfigurationError(
      "Usage: local-import-main <projectId> <expectedRevision> <snapshotPath> [idempotencyKey].",
    );
  }
  const [projectId = "", rawRevision = "", snapshotPath = "", suppliedKey] = args;
  if (projectId.length === 0 || snapshotPath.length === 0) {
    throw new LocalConfigurationError("Project ID and snapshot path are required.");
  }
  if (!/^\d+$/u.test(rawRevision)) {
    throw new LocalConfigurationError("expectedRevision must be a positive integer.");
  }
  const expectedRevision = Number(rawRevision);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new LocalConfigurationError("expectedRevision must be a positive integer.");
  }
  return {
    projectId,
    expectedRevision,
    snapshotPath: resolve(snapshotPath),
    idempotencyKey: suppliedKey ?? `legacy_${randomUUID()}`,
  };
}

async function readSnapshot(path: string): Promise<string> {
  const metadata = await stat(path);
  if (!metadata.isFile() || metadata.size > MAX_LEGACY_FILE_BYTES) {
    throw new LocalConfigurationError(
      "The legacy snapshot must be a regular file of at most 1 MiB.",
    );
  }
  const bytes = await readFile(path);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new LocalConfigurationError("The legacy snapshot must be valid UTF-8.");
  }
}

async function main(): Promise<void> {
  const input = parseArguments();
  const snapshot = await readSnapshot(input.snapshotPath);
  const config = readLocalProductionConfig();
  let runtime: LocalProductionRuntime | undefined;
  try {
    runtime = await createLocalProductionRuntime(config, { processLock: false });
    const report = await runtime.importLegacySnapshot({
      projectId: input.projectId,
      expectedRevision: input.expectedRevision,
      idempotencyKey: input.idempotencyKey,
      snapshot,
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally {
    if (runtime !== undefined) {
      await runtime.close();
    }
  }
}

main().catch((error: unknown) => {
  const message = error instanceof LocalConfigurationError || error instanceof StorageError
    ? error.message
    : "Legacy import failed. Check the snapshot, target revision and local database.";
  process.stderr.write(`PM Platform: ${message}\n`);
  process.exitCode = 1;
});
