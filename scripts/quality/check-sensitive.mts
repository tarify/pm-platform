import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runSensitiveChecks } from "./lib/sensitive.mts";
import { formatDiagnostic } from "./lib/util.mts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const result = runSensitiveChecks(root);

if (result.diagnostics.length > 0) {
  for (const diagnostic of result.diagnostics) {
    console.error(`quality:sensitive: ${formatDiagnostic(root, diagnostic)}`);
  }
  console.error(
    `quality:sensitive: ${result.diagnostics.length} error(s); rule output contains paths and line numbers only, never secret contents.`,
  );
  process.exitCode = 1;
} else {
  console.log(
    `quality:sensitive: OK - ${result.stats.walkedFiles} files walked, ${result.stats.contentScanned} content-scanned, ${result.stats.skippedFiles} binary/large files skipped by content.`,
  );
}