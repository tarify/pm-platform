import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  expandGlob,
  getString,
  isRecord,
  makeDiagnostic,
  readJsonFile,
  readTextFile,
  relativePosix,
  stripComments,
  walkFiles,
} from "./util.mts";
import type { Diagnostic } from "./util.mts";

export const UNIT_TEST_GLOBS: readonly string[] = [
  "packages/*/src/**/*.test.ts",
  "apps/*/src/**/*.test.ts",
  "plugins/*/src/**/*.test.ts",
];
export const CONTRACT_TEST_GLOB = "tests/contract/**/*.test.ts";
export const INTEGRATION_TEST_GLOB = "tests/integration/**/*.test.ts";
export const E2E_TEST_GLOB = "tests/e2e/**/*.test.ts";

/**
 * I004/M0 bootstrap exception. It is not a permanent empty-test allowance:
 * checkTestDiscovery revokes it automatically as soon as any production source
 * file contains non-empty code or any package entry exports a non-empty API.
 * I005 is the planned end of M0; the first business implementation must add
 * real unit tests rather than relying on this policy.
 */
export const UNIT_TEST_BOOTSTRAP_POLICY = {
  id: "M0-BOOTSTRAP-I004",
  allowedItems: ["I004"],
  expiresAtItem: "I005",
  expiresWhen:
    "Any production src entry is no longer exactly export {} or any additional production source file exists.",
} as const;

export interface TestLayerCounts {
  readonly unit: number;
  readonly contract: number;
  readonly integration: number;
  readonly e2e: number;
}

export interface BootstrapState {
  readonly active: boolean;
  readonly policyId: string;
}

export interface TestDiscoveryResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly warnings: readonly Diagnostic[];
  readonly layers: TestLayerCounts;
  readonly bootstrap: BootstrapState;
}

const SOURCE_FILE_PATTERN = /\.(?:tsx|ts|mts|cts)$/u;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:tsx|ts|mts|cts)$/u;
const DECLARATION_FILE_PATTERN = /\.d\.(?:ts|mts|cts)$/u;
const INDEX_FILE_NAMES = new Set([
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.cts",
]);

function countFiles(root: string, glob: string): number {
  return expandGlob(root, glob, {
    includeFiles: true,
    includeDirectories: false,
  }).length;
}

function readOptionalText(absolutePath: string): string | undefined {
  if (!existsSync(absolutePath)) {
    return undefined;
  }
  try {
    return readTextFile(absolutePath);
  } catch {
    return undefined;
  }
}

function checkVitestInclude(
  configPath: string,
  configText: string,
  globs: readonly string[],
  diagnostics: Diagnostic[],
): void {
  const code = stripComments(configText);
  for (const glob of globs) {
    if (!code.includes(glob)) {
      diagnostics.push(
        makeDiagnostic(
          "vitest-include-missing",
          `${configPath} must include the discovery glob "${glob}".`,
          configPath,
        ),
      );
    }
  }
}

function checkZeroTestGuard(
  configPath: string,
  configText: string,
  diagnostics: Diagnostic[],
): void {
  const code = stripComments(configText);
  if (/passWithNoTests\s*:\s*true/u.test(code)) {
    diagnostics.push(
      makeDiagnostic(
        "vitest-zero-test-guard",
        `${configPath} must not set passWithNoTests: true; an empty layer must fail.`,
        configPath,
      ),
    );
    return;
  }
  if (!/passWithNoTests\s*:\s*false/u.test(code)) {
    diagnostics.push(
      makeDiagnostic(
        "vitest-zero-test-guard-missing",
        `${configPath} must explicitly set passWithNoTests: false.`,
        configPath,
      ),
    );
  }
}

function findProductionBehaviorFiles(root: string): readonly string[] {
  const behaviorFiles: string[] = [];
  const packageDirectories = ["packages/*", "apps/*", "plugins/*"].flatMap(
    (glob) =>
      expandGlob(root, glob, {
        includeDirectories: true,
        includeFiles: false,
      }),
  );

  for (const packageDirectory of packageDirectories) {
    const sourceDirectory = join(packageDirectory, "src");
    if (!existsSync(sourceDirectory)) {
      continue;
    }
    for (const file of walkFiles(sourceDirectory)) {
      if (
        !SOURCE_FILE_PATTERN.test(file) ||
        TEST_FILE_PATTERN.test(file) ||
        DECLARATION_FILE_PATTERN.test(file)
      ) {
        continue;
      }
      const relativePath = relativePosix(root, file);
      const fileName = relativePath.slice(relativePath.lastIndexOf("/") + 1);
      if (INDEX_FILE_NAMES.has(fileName)) {
        const normalized = stripComments(readTextFile(file)).replace(/\s+/gu, "");
        if (
          normalized !== "" &&
          normalized !== "export{};" &&
          normalized !== "export{}"
        ) {
          behaviorFiles.push(relativePath);
        }
      } else {
        behaviorFiles.push(relativePath);
      }
    }
  }

  return behaviorFiles.sort();
}

export function checkTestDiscovery(root: string): TestDiscoveryResult {
  const diagnostics: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];
  const unitLayerCount = UNIT_TEST_GLOBS.reduce(
    (total, glob) => total + countFiles(root, glob),
    0,
  );
  const layers: TestLayerCounts = {
    unit: unitLayerCount,
    contract: countFiles(root, CONTRACT_TEST_GLOB),
    integration: countFiles(root, INTEGRATION_TEST_GLOB),
    e2e: countFiles(root, E2E_TEST_GLOB),
  };

  const defaultConfigPath = "vitest.config.mts";
  const defaultConfig = readOptionalText(join(root, defaultConfigPath));
  if (defaultConfig === undefined) {
    diagnostics.push(
      makeDiagnostic(
        "vitest-config-missing",
        "vitest.config.mts is required for default unit and contract discovery.",
        defaultConfigPath,
      ),
    );
  } else {
    checkVitestInclude(
      defaultConfigPath,
      defaultConfig,
      [...UNIT_TEST_GLOBS, CONTRACT_TEST_GLOB],
      diagnostics,
    );
  }

  const integrationConfigPath = "vitest.integration.config.mts";
  const integrationConfig = readOptionalText(join(root, integrationConfigPath));
  if (integrationConfig === undefined) {
    diagnostics.push(
      makeDiagnostic(
        "vitest-config-missing",
        "vitest.integration.config.mts is required for the integration layer.",
        integrationConfigPath,
      ),
    );
  } else {
    checkVitestInclude(
      integrationConfigPath,
      integrationConfig,
      [INTEGRATION_TEST_GLOB],
      diagnostics,
    );
    checkZeroTestGuard(
      integrationConfigPath,
      integrationConfig,
      diagnostics,
    );
  }

  const e2eConfigPath = "vitest.e2e.config.mts";
  const e2eConfig = readOptionalText(join(root, e2eConfigPath));
  if (e2eConfig === undefined) {
    diagnostics.push(
      makeDiagnostic(
        "vitest-config-missing",
        "vitest.e2e.config.mts is required for the e2e layer.",
        e2eConfigPath,
      ),
    );
  } else {
    checkVitestInclude(e2eConfigPath, e2eConfig, [E2E_TEST_GLOB], diagnostics);
    checkZeroTestGuard(e2eConfigPath, e2eConfig, diagnostics);
  }

  if (layers.contract === 0) {
    diagnostics.push(
      makeDiagnostic(
        "contract-tests-required",
        "tests/contract must contain at least one real test; the default runner must not pass with zero contract tests.",
        "tests/contract",
      ),
    );
  }

  let bootstrapActive = false;
  if (unitLayerCount === 0) {
    const behaviorFiles = findProductionBehaviorFiles(root);
    if (behaviorFiles.length > 0) {
      for (const file of behaviorFiles) {
        diagnostics.push(
          makeDiagnostic(
            "unit-tests-required",
            "The unit layer has 0 tests, but production source contains non-empty code. Add unit tests instead of relying on the M0 bootstrap policy.",
            file,
          ),
        );
      }
    } else {
      bootstrapActive = true;
      warnings.push(
        makeDiagnostic(
          "unit-tests-bootstrap",
          `Unit layer has 0 tests. ${UNIT_TEST_BOOTSTRAP_POLICY.id} allows this only while every production entry stays empty; it expires at ${UNIT_TEST_BOOTSTRAP_POLICY.expiresAtItem}.`,
        ),
      );
    }
  }

  return {
    diagnostics,
    warnings,
    layers: {
      unit: unitLayerCount,
      contract: layers.contract,
      integration: layers.integration,
      e2e: layers.e2e,
    },
    bootstrap: {
      active: bootstrapActive,
      policyId: UNIT_TEST_BOOTSTRAP_POLICY.id,
    },
  };
}

const REQUIRED_VERIFY_STEPS: readonly string[] = [
  "pnpm lint",
  "pnpm typecheck",
  "pnpm typecheck:scripts",
  "pnpm check:boundaries",
  "pnpm check:sensitive",
  "pnpm check:tests",
  "pnpm test",
  "pnpm check:packages",
];

const REQUIRED_QUALITY_SCRIPTS: readonly string[] = [
  "check:boundaries",
  "check:packages",
  "check:sensitive",
  "check:tests",
  "typecheck:scripts",
];

export function checkRootScripts(root: string): readonly Diagnostic[] {
  const packageJsonPath = join(root, "package.json");
  if (!existsSync(packageJsonPath)) {
    return [
      makeDiagnostic(
        "root-package-json-missing",
        "Root package.json is required to audit verify orchestration.",
        "package.json",
      ),
    ];
  }

  let packageJson: unknown;
  try {
    packageJson = readJsonFile(packageJsonPath);
  } catch (error) {
    return [
      makeDiagnostic(
        "root-package-json-invalid",
        `Root package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
        "package.json",
      ),
    ];
  }
  if (!isRecord(packageJson)) {
    return [
      makeDiagnostic(
        "root-package-json-invalid",
        "Root package.json must contain a JSON object.",
        "package.json",
      ),
    ];
  }
  const scripts = packageJson["scripts"];
  if (!isRecord(scripts)) {
    return [
      makeDiagnostic(
        "root-scripts-missing",
        "Root package.json must declare scripts.",
        "package.json",
      ),
    ];
  }

  const diagnostics: Diagnostic[] = [];
  for (const scriptName of REQUIRED_QUALITY_SCRIPTS) {
    if (getString(scripts, scriptName) === undefined) {
      diagnostics.push(
        makeDiagnostic(
          "root-script-missing",
          `Root package.json must declare the "${scriptName}" script.`,
          "package.json",
        ),
      );
    }
  }

  const verify = getString(scripts, "verify");
  if (verify === undefined) {
    diagnostics.push(
      makeDiagnostic(
        "verify-script-missing",
        "Root package.json must declare a verify script.",
        "package.json",
      ),
    );
  } else {
    const steps = verify
      .split("&&")
      .map((step) => step.trim())
      .filter((step) => step.length > 0);
    let previousIndex = -1;
    for (const requiredStep of REQUIRED_VERIFY_STEPS) {
      const index = steps.indexOf(requiredStep);
      if (index === -1) {
        diagnostics.push(
          makeDiagnostic(
            "verify-step-missing",
            `verify must run "${requiredStep}".`,
            "package.json",
          ),
        );
      } else if (index < previousIndex) {
        diagnostics.push(
          makeDiagnostic(
            "verify-step-order",
            `verify must run "${requiredStep}" after the preceding gate.`,
            "package.json",
          ),
        );
      } else {
        previousIndex = index;
      }
    }
    for (const externalLayer of [
      "pnpm test:integration",
      "pnpm test:e2e",
    ]) {
      if (steps.includes(externalLayer)) {
        diagnostics.push(
          makeDiagnostic(
            "verify-external-layer",
            `verify must not run ${externalLayer}; integration and e2e layers have separate commands and may need external services.`,
            "package.json",
          ),
        );
      }
    }
  }

  for (const [scriptName, command] of Object.entries(scripts)) {
    if (
      typeof command === "string" &&
      command.includes("--passWithNoTests")
    ) {
      diagnostics.push(
        makeDiagnostic(
          "zero-test-bypass",
          `Script "${scriptName}" must not use --passWithNoTests; layers are gated explicitly.`,
          "package.json",
        ),
      );
    }
  }

  const testCommand = getString(scripts, "test");
  if (
    testCommand === undefined ||
    !testCommand.includes("pnpm build") ||
    !testCommand.includes("vitest run")
  ) {
    diagnostics.push(
      makeDiagnostic(
        "test-script-contract",
        "test must build first and then run the default Vitest discovery.",
        "package.json",
      ),
    );
  }
  const unitCommand = getString(scripts, "test:unit");
  if (unitCommand === undefined || !unitCommand.includes("vitest run")) {
    diagnostics.push(
      makeDiagnostic(
        "test-unit-script-contract",
        "test:unit must run Vitest over source unit tests.",
        "package.json",
      ),
    );
  }
  for (const [scriptName, configName] of [
    ["test:integration", "vitest.integration.config.mts"],
    ["test:e2e", "vitest.e2e.config.mts"],
  ] as const) {
    const command = getString(scripts, scriptName);
    if (command === undefined || !command.includes(configName)) {
      diagnostics.push(
        makeDiagnostic(
          "test-layer-script-contract",
          `${scriptName} must invoke ${configName}.`,
          "package.json",
        ),
      );
    }
  }

  return diagnostics;
}