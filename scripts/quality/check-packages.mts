import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runPackageChecks } from "./lib/packages.mts";
import { formatDiagnostic } from "./lib/util.mts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const result = runPackageChecks(root);

if (result.diagnostics.length > 0) {
  for (const diagnostic of result.diagnostics) {
    console.error(`quality:packages: ${formatDiagnostic(root, diagnostic)}`);
  }
  console.error(
    `quality:packages: ${result.diagnostics.length} error(s); ${result.stats.presentArtifacts}/${result.stats.requiredArtifacts} required build artifacts present. Run pnpm build before pnpm check:packages.`,
  );
  process.exitCode = 1;
} else {
  const stats = result.stats;
  console.log(
    `quality:packages: OK - ${stats.workspacePackages} workspace packages, ${stats.productionPackages} production packages, ${stats.libraries} libraries, ${stats.buildUnits} build units, ${stats.presentArtifacts}/${stats.requiredArtifacts} required build artifacts present.`,
  );
}