import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { extractSourceImports } from "./imports.mts";
import {
  makeDiagnostic,
  isPathInside,
  isRecord,
  readTextFile,
  relativePosix,
  walkFiles,
} from "./util.mts";
import type { Diagnostic } from "./util.mts";
import {
  allowedTargets,
  buildInternalGraph,
  declaredDependencies,
  discoverWorkspace,
  findInternalCycles,
  isProductionPackage,
  validateInternalProtocols,
  validateProductionMapping,
} from "./workspace.mts";
import type {
  DependencyField,
  PackageInfo,
  WorkspaceInfo,
} from "./workspace.mts";

const SOURCE_FILE_PATTERN = /\.(?:tsx|ts|mts|cts)$/u;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:tsx|ts|mts|cts)$/u;
const DECLARATION_FILE_PATTERN = /\.d\.(?:ts|mts|cts)$/u;

export interface BoundaryStats {
  readonly workspacePackages: number;
  readonly productionPackages: number;
  readonly sourceFiles: number;
  readonly importReferences: number;
  readonly workspaceImportEdges: number;
  readonly manifestEdges: number;
  readonly cycles: number;
}

export interface BoundaryResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly stats: BoundaryStats;
}

interface ImportContext {
  readonly root: string;
  readonly pkg: PackageInfo;
  readonly file: string;
  readonly specifier: string;
  readonly line: number;
  readonly internalNames: ReadonlySet<string>;
  readonly declared: ReadonlyMap<string, readonly DependencyField[]>;
}

function listProductionSourceFiles(pkg: PackageInfo): readonly string[] {
  const sourceDir = join(pkg.absDir, "src");
  if (!existsSync(sourceDir)) {
    return [];
  }
  return walkFiles(sourceDir).filter(
    (file) =>
      SOURCE_FILE_PATTERN.test(file) &&
      !TEST_FILE_PATTERN.test(file) &&
      !DECLARATION_FILE_PATTERN.test(file),
  );
}

function declaredFieldMap(
  pkg: PackageInfo,
): ReadonlyMap<string, readonly DependencyField[]> {
  const result = new Map<string, DependencyField[]>();
  for (const dependency of declaredDependencies(pkg)) {
    const fields = result.get(dependency.name) ?? [];
    fields.push(dependency.field);
    result.set(dependency.name, fields);
  }
  return result;
}

function externalPackageName(specifier: string): string {
  const segments = specifier.split("/");
  const first = segments[0] ?? specifier;
  if (!specifier.startsWith("@")) {
    return first;
  }
  const second = segments[1];
  return second === undefined || second.length === 0
    ? specifier
    : `${first}/${second}`;
}

function classifyImport(context: ImportContext): Diagnostic | undefined {
  const {
    root,
    pkg,
    file,
    specifier,
    line,
    internalNames,
    declared,
  } = context;
  const filePath = relativePosix(root, file);

  if (specifier.startsWith(".")) {
    const target = resolve(dirname(file), specifier);
    if (!isPathInside(pkg.absDir, target)) {
      return makeDiagnostic(
        "cross-package-relative-import",
        `Relative import "${specifier}" leaves ${pkg.dir}; import the target package through its public root entry instead.`,
        filePath,
        line,
      );
    }
    return undefined;
  }

  if (specifier.startsWith("@pm-platform/")) {
    const segments = specifier.split("/");
    const baseName = segments.slice(0, 2).join("/");
    if (segments.length > 2) {
      return makeDiagnostic(
        "deep-workspace-import",
        `Import "${specifier}" bypasses the public root entry; import "${baseName}" instead.`,
        filePath,
        line,
      );
    }
    if (!internalNames.has(specifier)) {
      return makeDiagnostic(
        "unknown-workspace-package",
        `${pkg.name} imports ${specifier}, but that workspace package was not discovered.`,
        filePath,
        line,
      );
    }
    const declaredFields = declared.get(specifier) ?? [];
    if (declaredFields.length === 0) {
      return makeDiagnostic(
        "undeclared-workspace-dependency",
        `${pkg.name} imports ${specifier}, but ${pkg.dir}/package.json does not declare it in dependencies, devDependencies, peerDependencies or optionalDependencies.`,
        filePath,
        line,
      );
    }
    const allowed = allowedTargets(pkg.name);
    if (!allowed.includes(specifier)) {
      return makeDiagnostic(
        "forbidden-import-direction",
        `${pkg.name} must not import ${specifier}; package contract allows: ${allowed.length === 0 ? "no workspace packages": allowed.join(", ")}.`,
        filePath,
        line,
      );
    }
    return undefined;
  }

  if (isBuiltin(specifier)) {
    if (pkg.name === "@pm-platform/core") {
      return makeDiagnostic(
        "core-node-import",
        `Core must not import Node builtin "${specifier}".`,
        filePath,
        line,
      );
    }
    return undefined;
  }

  if (pkg.name === "@pm-platform/core") {
    return makeDiagnostic(
      "core-external-import",
      `Core must not import external module "${specifier}".`,
      filePath,
      line,
    );
  }

  const packageName = externalPackageName(specifier);
  const declaredFields = declared.get(packageName) ?? [];
  if (declaredFields.length === 0) {
    return makeDiagnostic(
      "ghost-dependency",
      `${pkg.name} imports "${specifier}" from package "${packageName}", but ${pkg.dir}/package.json does not declare "${packageName}" in any dependency field.`,
      filePath,
      line,
    );
  }

  return undefined;
}

function checkManifestDirections(
  workspace: WorkspaceInfo,
  internalNames: ReadonlySet<string>,
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const pkg of workspace.packages) {
    if (!isProductionPackage(pkg)) {
      continue;
    }
    const allowed = allowedTargets(pkg.name);
    for (const dependency of declaredDependencies(pkg)) {
      if (!internalNames.has(dependency.name)) {
        continue;
      }
      if (!allowed.includes(dependency.name)) {
        diagnostics.push(
          makeDiagnostic(
            "forbidden-manifest-edge",
            `${pkg.name} declares ${dependency.name} in ${dependency.field}; package contract allows: ${allowed.length === 0 ? "no workspace packages": allowed.join(", ")}.`,
            `${pkg.dir}/package.json`,
          ),
        );
      }
    }

    if (pkg.name !== "@pm-platform/core") {
      continue;
    }
    for (const field of [
      "dependencies",
      "peerDependencies",
      "optionalDependencies",
    ] as const) {
      const value = pkg.manifest[field];
      if (!isRecord(value)) {
        continue;
      }
      for (const dependencyName of Object.keys(value)) {
        if (
          internalNames.has(dependencyName) ||
          dependencyName.startsWith("@pm-platform/")
        ) {
          continue;
        }
        diagnostics.push(
          makeDiagnostic(
            "core-external-dependency",
            `Core must keep zero external runtime dependencies, found "${dependencyName}" in ${field}.`,
            `${pkg.dir}/package.json`,
          ),
        );
      }
    }
  }

  return diagnostics;
}

export function runBoundaryChecks(root: string): BoundaryResult {
  const workspace = discoverWorkspace(root);
  const productionPackages = workspace.packages.filter(isProductionPackage);
  const internalNames = new Set(workspace.packages.map((pkg) => pkg.name));
  const diagnostics: Diagnostic[] = [
    ...workspace.diagnostics,
    ...validateProductionMapping(workspace),
    ...validateInternalProtocols(workspace),
    ...checkManifestDirections(workspace, internalNames),
  ];

  let sourceFiles = 0;
  let importReferences = 0;
  const workspaceEdges = new Set<string>();

  for (const pkg of productionPackages) {
    const declared = declaredFieldMap(pkg);
    for (const file of listProductionSourceFiles(pkg)) {
      sourceFiles += 1;
      const sourceText = readTextFile(file);
      for (const sourceImport of extractSourceImports(sourceText, file)) {
        importReferences += 1;
        if (internalNames.has(sourceImport.specifier)) {
          workspaceEdges.add(`${pkg.name}\u0000${sourceImport.specifier}`);
        }
        const diagnostic = classifyImport({
          root,
          pkg,
          file,
          specifier: sourceImport.specifier,
          line: sourceImport.line,
          internalNames,
          declared,
        });
        if (diagnostic !== undefined) {
          diagnostics.push(diagnostic);
        }
      }
    }
  }

  const graph = buildInternalGraph(workspace);
  const cycles = findInternalCycles(graph);
  for (const cycle of cycles) {
    diagnostics.push(
      makeDiagnostic(
        "internal-dependency-cycle",
        `Manifest dependency cycle: ${cycle.join(" -> ")}. Internal dependencies must be acyclic in every dependency field.`,
      ),
    );
  }

  return {
    diagnostics,
    stats: {
      workspacePackages: workspace.packages.length,
      productionPackages: productionPackages.length,
      sourceFiles,
      importReferences,
      workspaceImportEdges: workspaceEdges.size,
      manifestEdges: graph.edgeCount,
      cycles: cycles.length,
    },
  };
}