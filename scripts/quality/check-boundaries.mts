import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBoundaryChecks } from "./lib/boundaries.mts";
import { formatDiagnostic } from "./lib/util.mts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const result = runBoundaryChecks(root);

if (result.diagnostics.length > 0) {
  for (const diagnostic of result.diagnostics) {
    console.error(`quality:boundaries: ${formatDiagnostic(root, diagnostic)}`);
  }
  console.error(
    `quality:boundaries: ${result.diagnostics.length} error(s) across ${result.stats.workspacePackages} workspace package(s).`,
  );
  process.exitCode = 1;
} else {
  const stats = result.stats;
  console.log(
    `quality:boundaries: OK - ${stats.workspacePackages} workspace packages, ${stats.productionPackages} production packages, ${stats.sourceFiles} source files, ${stats.importReferences} import references, ${stats.workspaceImportEdges} workspace import edges, ${stats.manifestEdges} manifest edges, ${stats.cycles} cycles.`,
  );
}