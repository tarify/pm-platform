import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, win32 } from "node:path";
import {
  getString,
  isRecord,
  isPathInside,
  isStringArray,
  makeDiagnostic,
  readJsonFile,
  relativePosix,
  walkFiles,
} from "./util.mts";
import type { Diagnostic } from "./util.mts";
import {
  EXPECTED_NODE_ENGINE,
  EXPECTED_PACKAGE_VERSION,
  PRODUCTION_CONTRACTS,
  declaredDependencies,
  discoverWorkspace,
  isProductionPackage,
  validateInternalProtocols,
  validateProductionMapping,
} from "./workspace.mts";
import type { PackageInfo, WorkspaceInfo } from "./workspace.mts";

const LIBRARY_ROOT_CONDITIONS = ["types", "import", "default"] as const;
const REQUIRED_DIST_FILES = [
  "dist/index.js",
  "dist/index.d.ts",
  "dist/index.d.ts.map",
  "dist/index.js.map",
] as const;
const DIST_TEST_ARTIFACT_PATTERN = /\.(?:test|spec|test-support)\.(?:js|d\.ts|js\.map|d\.ts\.map)$/u;

function requiredDistFiles(): readonly string[] {
  return REQUIRED_DIST_FILES;
}

export interface PackageStats {
  readonly workspacePackages: number;
  readonly productionPackages: number;
  readonly libraries: number;
  readonly buildUnits: number;
  readonly requiredArtifacts: number;
  readonly presentArtifacts: number;
}

export interface PackageCheckResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly stats: PackageStats;
}

export interface BuildArtifactCheck {
  readonly diagnostics: readonly Diagnostic[];
  readonly required: number;
  readonly present: number;
}

function isFile(absolutePath: string): boolean {
  try {
    return statSync(absolutePath).isFile();
  } catch {
    return false;
  }
}

export function validateCommonManifest(pkg: PackageInfo): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const manifestPath = `${pkg.dir}/package.json`;

  if (pkg.manifest["private"] !== true) {
    diagnostics.push(
      makeDiagnostic(
        "manifest-private",
        `${pkg.name} must set "private": true.`,
        manifestPath,
      ),
    );
  }
  // Host plugins ship their own release version because the host installs and
  // upgrades them; library and app packages stay on the workspace baseline.
  const expectedVersion = pkg.kind === "plugin" ? undefined : EXPECTED_PACKAGE_VERSION;
  const version = pkg.manifest["version"];
  if (
    typeof version !== "string" ||
    (expectedVersion !== undefined && version !== expectedVersion)
  ) {
    diagnostics.push(
      makeDiagnostic(
        "manifest-version",
        expectedVersion === undefined
          ? `${pkg.name} must declare a version string.`
          : `${pkg.name} must use version "${expectedVersion}".`,
        manifestPath,
      ),
    );
  }
  if (pkg.manifest["type"] !== "module") {
    diagnostics.push(
      makeDiagnostic(
        "manifest-type",
        `${pkg.name} must set "type": "module".`,
        manifestPath,
      ),
    );
  }

  const engines = pkg.manifest["engines"];
  const nodeRange = isRecord(engines) ? getString(engines, "node") : undefined;
  if (nodeRange !== EXPECTED_NODE_ENGINE) {
    diagnostics.push(
      makeDiagnostic(
        "manifest-engines",
        `${pkg.name} must declare engines.node "${EXPECTED_NODE_ENGINE}".`,
        manifestPath,
      ),
    );
  }

  return diagnostics;
}

export function validateLibraryManifest(
  pkg: PackageInfo,
): readonly Diagnostic[] {
  if (pkg.kind !== "library") {
    return [];
  }
  const diagnostics: Diagnostic[] = [];
  const manifestPath = `${pkg.dir}/package.json`;

  if (pkg.manifest["main"] !== "./dist/index.js") {
    diagnostics.push(
      makeDiagnostic(
        "library-main",
        `${pkg.name} must set main to "./dist/index.js".`,
        manifestPath,
      ),
    );
  }
  if (pkg.manifest["types"] !== "./dist/index.d.ts") {
    diagnostics.push(
      makeDiagnostic(
        "library-types",
        `${pkg.name} must set types to "./dist/index.d.ts".`,
        manifestPath,
      ),
    );
  }

  const files = pkg.manifest["files"];
  if (!isStringArray(files) || files.length !== 1 || files[0] !== "dist") {
    diagnostics.push(
      makeDiagnostic(
        "library-files",
        `${pkg.name} must publish exactly files: ["dist"].`,
        manifestPath,
      ),
    );
  }
  if (pkg.manifest["sideEffects"] !== false) {
    diagnostics.push(
      makeDiagnostic(
        "library-side-effects",
        `${pkg.name} must set "sideEffects": false.`,
        manifestPath,
      ),
    );
  }

  const exportsValue = pkg.manifest["exports"];
  if (!isRecord(exportsValue)) {
    diagnostics.push(
      makeDiagnostic(
        "library-exports",
        `${pkg.name} must expose a single "." export.`,
        manifestPath,
      ),
    );
    return diagnostics;
  }

  const exportKeys = Object.keys(exportsValue);
  if (exportKeys.length !== 1 || exportKeys[0] !== ".") {
    diagnostics.push(
      makeDiagnostic(
        "library-exports",
        `${pkg.name} must expose only the "." public root entry; found ${exportKeys.map((key) => JSON.stringify(key)).join(", ")}.`,
        manifestPath,
      ),
    );
  }

  const rootExport = exportsValue["."];
  if (!isRecord(rootExport)) {
    diagnostics.push(
      makeDiagnostic(
        "library-exports",
        `${pkg.name} exports["."] must be a condition object.`,
        manifestPath,
      ),
    );
    return diagnostics;
  }

  const conditionKeys = Object.keys(rootExport);
  if (
    conditionKeys.length !== LIBRARY_ROOT_CONDITIONS.length ||
    !LIBRARY_ROOT_CONDITIONS.every((key, index) => conditionKeys[index] === key)
  ) {
    diagnostics.push(
      makeDiagnostic(
        "library-export-conditions",
        `${pkg.name} exports["."] must declare types, import and default in that order.`,
        manifestPath,
      ),
    );
  }
  const expectedTargets: Readonly<Record<string, string>> = {
    types: "./dist/index.d.ts",
    import: "./dist/index.js",
    default: "./dist/index.js",
  };
  for (const condition of LIBRARY_ROOT_CONDITIONS) {
    if (rootExport[condition] !== expectedTargets[condition]) {
      diagnostics.push(
        makeDiagnostic(
          "library-export-conditions",
          `${pkg.name} exports["."].${condition} must be "${expectedTargets[condition] ?? ""}".`,
          manifestPath,
        ),
      );
    }
  }

  return diagnostics;
}

export interface EntryTarget {
  readonly source: string;
  readonly target: string;
}

function collectExportTargets(
  value: unknown,
  source: string,
  targets: EntryTarget[],
): void {
  if (typeof value === "string") {
    targets.push({ source, target: value });
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    collectExportTargets(child, `${source}.${key}`, targets);
  }
}

export function collectPackageEntryTargets(
  pkg: PackageInfo,
): readonly EntryTarget[] {
  const targets: EntryTarget[] = [];
  const main = getString(pkg.manifest, "main");
  if (main !== undefined) {
    targets.push({ source: "main", target: main });
  }
  const types = getString(pkg.manifest, "types");
  if (types !== undefined) {
    targets.push({ source: "types", target: types });
  }
  const exportsValue = pkg.manifest["exports"];
  if (exportsValue !== undefined) {
    collectExportTargets(exportsValue, "exports", targets);
  }
  return targets;
}

export function checkPackageEntryTargets(
  pkg: PackageInfo,
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const checked = new Set<string>();

  for (const entry of collectPackageEntryTargets(pkg)) {
    if (checked.has(entry.target)) {
      continue;
    }
    checked.add(entry.target);
    const manifestPath = `${pkg.dir}/package.json`;
    if (!entry.target.startsWith("./")) {
      diagnostics.push(
        makeDiagnostic(
          "entry-target-invalid",
          `${pkg.name} ${entry.source} target "${entry.target}" must be a relative "./" path inside the package.`,
          manifestPath,
        ),
      );
      continue;
    }
    if (entry.target.includes("*")) {
      continue;
    }
    const resolvedTarget = resolve(pkg.absDir, entry.target);
    if (!isPathInside(pkg.absDir, resolvedTarget)) {
      diagnostics.push(
        makeDiagnostic(
          "entry-target-invalid",
          `${pkg.name} ${entry.source} target "${entry.target}" escapes the package directory.`,
          manifestPath,
        ),
      );
      continue;
    }
    if (!isFile(resolvedTarget)) {
      diagnostics.push(
        makeDiagnostic(
          "entry-target-missing",
          `${pkg.name} ${entry.source} target "${entry.target}" does not exist; run pnpm build.`,
          manifestPath,
        ),
      );
    }
  }

  return diagnostics;
}

function readBuildConfig(pkg: PackageInfo): Record<string, unknown> | undefined {
  const buildConfigPath = join(pkg.absDir, "tsconfig.build.json");
  if (!existsSync(buildConfigPath)) {
    return undefined;
  }
  try {
    const value = readJsonFile(buildConfigPath);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

interface BuildInfoResolution {
  readonly relativePath?: string;
  readonly diagnostic?: Diagnostic;
}

function isAbsoluteAnyPlatform(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value);
}

function resolveBuildInfoPath(pkg: PackageInfo): BuildInfoResolution {
  const buildConfig = readBuildConfig(pkg);
  if (buildConfig === undefined) {
    return { relativePath: "tsconfig.build.tsbuildinfo" };
  }
  const compilerOptions = buildConfig["compilerOptions"];
  if (!isRecord(compilerOptions)) {
    return { relativePath: "tsconfig.build.tsbuildinfo" };
  }

  const configuredValue = compilerOptions["tsBuildInfoFile"];
  if (configuredValue === undefined) {
    return { relativePath: "tsconfig.build.tsbuildinfo" };
  }
  if (typeof configuredValue !== "string" || configuredValue.length === 0) {
    return {
      diagnostic: makeDiagnostic(
        "build-info-path-invalid",
        `${pkg.name} tsconfig.build.json tsBuildInfoFile must be a non-empty package-relative path.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    };
  }
  if (isAbsoluteAnyPlatform(configuredValue)) {
    return {
      diagnostic: makeDiagnostic(
        "build-info-path-invalid",
        `${pkg.name} tsconfig.build.json tsBuildInfoFile "${configuredValue}" must not be an absolute path; use a package-relative path.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    };
  }

  const resolvedPath = resolve(pkg.absDir, configuredValue);
  if (!isPathInside(pkg.absDir, resolvedPath)) {
    return {
      diagnostic: makeDiagnostic(
        "build-info-path-invalid",
        `${pkg.name} tsconfig.build.json tsBuildInfoFile "${configuredValue}" escapes the package directory.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    };
  }

  return { relativePath: configuredValue };
}

interface BuildArtifactList {
  readonly paths: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
}

function checkBuildArtifactList(pkg: PackageInfo): BuildArtifactList {
  const buildInfo = resolveBuildInfoPath(pkg);
  const paths: string[] = [...requiredDistFiles()];
  const diagnostics: Diagnostic[] = [];
  if (buildInfo.relativePath !== undefined) {
    paths.push(buildInfo.relativePath);
  }
  if (buildInfo.diagnostic !== undefined) {
    diagnostics.push(buildInfo.diagnostic);
  }
  return { paths, diagnostics };
}

export function checkBuildArtifacts(pkg: PackageInfo): BuildArtifactCheck {
  const artifactList = checkBuildArtifactList(pkg);
  const diagnostics: Diagnostic[] = [...artifactList.diagnostics];
  let present = 0;

  for (const relativePath of artifactList.paths) {
    if (isFile(resolve(pkg.absDir, relativePath))) {
      present += 1;
      continue;
    }
    diagnostics.push(
      makeDiagnostic(
        "missing-build-artifact",
        `${pkg.name} is missing ${relativePath}; run pnpm build before pnpm check:packages.`,
        `${pkg.dir}/${relativePath}`,
      ),
    );
  }

  const distDirectory = join(pkg.absDir, "dist");
  if (existsSync(distDirectory)) {
    const distFiles = walkFiles(distDirectory);
    for (const file of distFiles) {
      const relativeToPackage = relativePosix(pkg.absDir, file);
      const relativeToDist = relativePosix(distDirectory, file);
      const segments = relativeToDist.split("/");
      if (
        DIST_TEST_ARTIFACT_PATTERN.test(relativeToDist) ||
        segments.includes("__tests__")
      ) {
        diagnostics.push(
          makeDiagnostic(
            "dist-test-artifact",
            `${pkg.name} publishes a test artifact at ${relativeToPackage}; build configs must exclude tests.`,
            `${pkg.dir}/${relativeToPackage}`,
          ),
        );
      }
    }
  }

  return { diagnostics, required: artifactList.paths.length, present };
}

export function checkBuildConfiguration(
  pkg: PackageInfo,
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const buildConfigPath = join(pkg.absDir, "tsconfig.build.json");

  if (!existsSync(join(pkg.absDir, "tsconfig.json"))) {
    diagnostics.push(
      makeDiagnostic(
        "missing-tsconfig",
        `${pkg.name} must have tsconfig.json.`,
        `${pkg.dir}/tsconfig.json`,
      ),
    );
  }
  if (!existsSync(buildConfigPath)) {
    diagnostics.push(
      makeDiagnostic(
        "missing-build-tsconfig",
        `${pkg.name} must have tsconfig.build.json.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
    return diagnostics;
  }

  let buildConfig: unknown;
  try {
    buildConfig = readJsonFile(buildConfigPath);
  } catch (error) {
    diagnostics.push(
      makeDiagnostic(
        "build-tsconfig-invalid",
        `${pkg.name} tsconfig.build.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
    return diagnostics;
  }
  if (!isRecord(buildConfig)) {
    diagnostics.push(
      makeDiagnostic(
        "build-tsconfig-invalid",
        `${pkg.name} tsconfig.build.json must be a JSON object.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
    return diagnostics;
  }

  const compilerOptions = buildConfig["compilerOptions"];
  if (!isRecord(compilerOptions)) {
    diagnostics.push(
      makeDiagnostic(
        "build-tsconfig-options",
        `${pkg.name} tsconfig.build.json must declare compilerOptions.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
    return diagnostics;
  }

  const expectedOptions: readonly (readonly [string, unknown])[] = [
    ["outDir", "dist"],
    ["rootDir", "src"],
    ["noEmit", false],
    ["composite", true],
    ["declaration", true],
    ["declarationMap", true],
    ["sourceMap", true],
  ];
  for (const [key, expected] of expectedOptions) {
    if (compilerOptions[key] !== expected) {
      diagnostics.push(
        makeDiagnostic(
          "build-tsconfig-options",
          `${pkg.name} tsconfig.build.json must set compilerOptions.${key} to ${JSON.stringify(expected)}.`,
          `${pkg.dir}/tsconfig.build.json`,
        ),
      );
    }
  }
  const buildInfoValue = compilerOptions["tsBuildInfoFile"];
  if (typeof buildInfoValue !== "string" || buildInfoValue.length === 0) {
    diagnostics.push(
      makeDiagnostic(
        "build-tsconfig-options",
        `${pkg.name} tsconfig.build.json must declare an explicit .tsbuildinfo path.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
  } else if (isAbsoluteAnyPlatform(buildInfoValue)) {
    diagnostics.push(
      makeDiagnostic(
        "build-info-path-invalid",
        `${pkg.name} tsconfig.build.json tsBuildInfoFile "${buildInfoValue}" must not be an absolute path; use a package-relative path.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
  } else if (!isPathInside(pkg.absDir, resolve(pkg.absDir, buildInfoValue))) {
    diagnostics.push(
      makeDiagnostic(
        "build-info-path-invalid",
        `${pkg.name} tsconfig.build.json tsBuildInfoFile "${buildInfoValue}" escapes the package directory.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
  } else if (!buildInfoValue.endsWith(".tsbuildinfo")) {
    diagnostics.push(
      makeDiagnostic(
        "build-tsconfig-options",
        `${pkg.name} tsconfig.build.json must declare an explicit .tsbuildinfo path.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
  }

  const include = buildConfig["include"];
  if (!isStringArray(include) || !include.includes("src/**/*.ts")) {
    diagnostics.push(
      makeDiagnostic(
        "build-tsconfig-include",
        `${pkg.name} tsconfig.build.json must include "src/**/*.ts".`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
  }
  const exclude = buildConfig["exclude"];
  if (!isStringArray(exclude) || !exclude.includes("src/**/*.test.ts")) {
    diagnostics.push(
      makeDiagnostic(
        "build-tsconfig-exclude",
        `${pkg.name} tsconfig.build.json must exclude "src/**/*.test.ts".`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
  }

  return diagnostics;
}

export function validateBuildReferences(
  pkg: PackageInfo,
  workspace: WorkspaceInfo,
): readonly Diagnostic[] {
  if (!isProductionPackage(pkg)) {
    return [];
  }
  const diagnostics: Diagnostic[] = [];
  const buildConfigPath = join(pkg.absDir, "tsconfig.build.json");
  if (!existsSync(buildConfigPath)) {
    return diagnostics;
  }
  let buildConfig: unknown;
  try {
    buildConfig = readJsonFile(buildConfigPath);
  } catch {
    return diagnostics;
  }
  if (!isRecord(buildConfig)) {
    return diagnostics;
  }

  const references = buildConfig["references"];
  if (references !== undefined && !Array.isArray(references)) {
    diagnostics.push(
      makeDiagnostic(
        "build-references-invalid",
        `${pkg.name} tsconfig.build.json references must be an array.`,
        `${pkg.dir}/tsconfig.build.json`,
      ),
    );
    return diagnostics;
  }

  const referencedNames = new Set<string>();
  const productionPackages = workspace.packages.filter(isProductionPackage);
  for (const reference of references ?? []) {
    if (!isRecord(reference) || typeof reference["path"] !== "string") {
      diagnostics.push(
        makeDiagnostic(
          "build-references-invalid",
          `${pkg.name} tsconfig.build.json contains a reference without a string path.`,
          `${pkg.dir}/tsconfig.build.json`,
        ),
      );
      continue;
    }
    const referencedPath = resolve(pkg.absDir, reference["path"]);
    const target = productionPackages.find(
      (candidate) =>
        resolve(candidate.absDir, "tsconfig.build.json") === referencedPath,
    );
    if (target === undefined) {
      diagnostics.push(
        makeDiagnostic(
          "build-reference-unknown",
          `${pkg.name} references ${reference["path"]}, which is not a discovered production build config.`,
          `${pkg.dir}/tsconfig.build.json`,
        ),
      );
      continue;
    }
    referencedNames.add(target.name);
  }

  const declaredInternal = new Set(
    declaredDependencies(pkg)
      .map((dependency) => dependency.name)
      .filter((name) => workspace.byName.has(name)),
  );
  for (const name of declaredInternal) {
    if (!referencedNames.has(name)) {
      diagnostics.push(
        makeDiagnostic(
          "build-reference-missing",
          `${pkg.name} declares ${name} but does not reference its tsconfig.build.json.`,
          `${pkg.dir}/tsconfig.build.json`,
        ),
      );
    }
  }
  for (const name of referencedNames) {
    if (!declaredInternal.has(name)) {
      diagnostics.push(
        makeDiagnostic(
          "build-reference-undeclared",
          `${pkg.name} references ${name} without declaring it as an internal dependency.`,
          `${pkg.dir}/tsconfig.build.json`,
        ),
      );
    }
  }

  return diagnostics;
}

export function runPackageChecks(root: string): PackageCheckResult {
  const workspace = discoverWorkspace(root);
  const diagnostics: Diagnostic[] = [
    ...workspace.diagnostics,
    ...validateProductionMapping(workspace),
    ...validateInternalProtocols(workspace),
  ];

  let buildUnits = 0;
  let requiredArtifacts = 0;
  let presentArtifacts = 0;

  for (const pkg of workspace.packages) {
    diagnostics.push(...validateCommonManifest(pkg));
    if (pkg.kind === "library") {
      diagnostics.push(...validateLibraryManifest(pkg));
    }
    diagnostics.push(...checkPackageEntryTargets(pkg));

    if (!isProductionPackage(pkg)) {
      continue;
    }
    buildUnits += 1;
    diagnostics.push(...checkBuildConfiguration(pkg));
    diagnostics.push(...validateBuildReferences(pkg, workspace));
    const artifactCheck = checkBuildArtifacts(pkg);
    diagnostics.push(...artifactCheck.diagnostics);
    requiredArtifacts += artifactCheck.required;
    presentArtifacts += artifactCheck.present;
  }

  return {
    diagnostics,
    stats: {
      workspacePackages: workspace.packages.length,
      productionPackages: workspace.packages.filter(isProductionPackage).length,
      libraries: PRODUCTION_CONTRACTS.filter(
        (contract) => contract.kind === "library",
      ).length,
      buildUnits,
      requiredArtifacts,
      presentArtifacts,
    },
  };
}