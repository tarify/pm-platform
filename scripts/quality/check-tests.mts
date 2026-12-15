import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkRootScripts,
  checkTestDiscovery,
  UNIT_TEST_BOOTSTRAP_POLICY,
} from "./lib/test-discovery.mts";
import { formatDiagnostic } from "./lib/util.mts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const discovery = checkTestDiscovery(root);
const diagnostics = [...discovery.diagnostics, ...checkRootScripts(root)];

for (const warning of discovery.warnings) {
  console.error(
    `quality:tests: warning ${formatDiagnostic(root, warning)}`,
  );
}

if (diagnostics.length > 0) {
  for (const diagnostic of diagnostics) {
    console.error(`quality:tests: ${formatDiagnostic(root, diagnostic)}`);
  }
  console.error(
    `quality:tests: ${diagnostics.length} error(s); unit=${discovery.layers.unit}, contract=${discovery.layers.contract}, integration=${discovery.layers.integration}, e2e=${discovery.layers.e2e}.`,
  );
  process.exitCode = 1;
} else {
  const bootstrap = discovery.bootstrap.active
    ? `bootstrap=${UNIT_TEST_BOOTSTRAP_POLICY.id} (expires at ${UNIT_TEST_BOOTSTRAP_POLICY.expiresAtItem})`
    : "bootstrap=inactive";
  console.log(
    `quality:tests: OK - unit=${discovery.layers.unit} file(s), contract=${discovery.layers.contract} file(s), integration=${discovery.layers.integration} file(s), e2e=${discovery.layers.e2e} file(s); ${bootstrap}.`,
  );
}