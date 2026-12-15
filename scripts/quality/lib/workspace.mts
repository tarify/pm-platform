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
} from "./util.mts";
import type { Diagnostic } from "./util.mts";

export type PackageKind = "library" | "app" | "plugin" | "test" | "other";

export interface PackageInfo {
  readonly dir: string;
  readonly absDir: string;
  readonly name: string;
  readonly kind: PackageKind;
  readonly manifest: Record<string, unknown>;
}

export interface WorkspaceInfo {
  readonly root: string;
  readonly globs: readonly string[];
  readonly packages: readonly PackageInfo[];
  readonly byName: ReadonlyMap<string, PackageInfo>;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ProductionContract {
  readonly dir: string;
  readonly name: string;
  readonly kind: "library" | "app" | "plugin";
}

export const EXPECTED_NODE_ENGINE = "^22.13.0 || ^24.0.0 || >=26.0.0";
export const EXPECTED_PACKAGE_VERSION = "0.0.0";

/** Package names and locations fixed by . */
export const PRODUCTION_CONTRACTS: readonly ProductionContract[] = [
  // Low-layer, host-neutral local configuration . A leaf library:
  // every local settings adapter may depend on it; it depends on no workspace
  // package so the graph stays acyclic.
  {
    dir: "packages/local-config",
    name: "@pm-platform/local-config",
    kind: "library",
  },
  { dir: "packages/core", name: "@pm-platform/core", kind: "library" },
  { dir: "packages/storage", name: "@pm-platform/storage", kind: "library" },
  { dir: "packages/mcp", name: "@pm-platform/mcp", kind: "library" },
  {
    dir: "packages/mcp-host",
    name: "@pm-platform/mcp-host",
    kind: "library",
  },
  {
    dir: "packages/plugin-settings",
    name: "@pm-platform/plugin-settings",
    kind: "library",
  },
  {
    dir: "packages/local-workspaces",
    name: "@pm-platform/local-workspaces",
    kind: "library",
  },
  // the shared local service control facade used by the CLI. It
  // owns the fixed scheduled-task/script surface, not a supervisor.
  {
    dir: "packages/local-service",
    name: "@pm-platform/local-service",
    kind: "library",
  },
  // the embedded PostgreSQL adapter for the solo deployment
  // profile. It implements the Storage SQL port; Storage stays driver
  // agnostic and never depends on it.
  {
    dir: "packages/embedded-pg",
    name: "@pm-platform/embedded-pg",
    kind: "library",
  },
  { dir: "packages/sdk", name: "@pm-platform/sdk", kind: "library" },
  { dir: "packages/ai", name: "@pm-platform/ai", kind: "library" },
  { dir: "apps/server", name: "@pm-platform/server", kind: "app" },
  { dir: "apps/console", name: "@pm-platform/console", kind: "app" },
  // Independent pm executable : composes local settings and the
  // shared mcp-host runtime; it never reaches Core/Storage directly.
  { dir: "apps/cli", name: "@pm-platform/cli", kind: "app" },
];

/**
 * Allowed internal import directions, copied explicitly from .
 * Every edge not listed here is forbidden, and every actual production import
 * must also be declared in the importing package manifest.
 */
const ALLOWED_EDGE_LIST: readonly (readonly [
  string,
  readonly string[],
])[] = [
  ["@pm-platform/core", []],
  // the low layer is a leaf; consumers may depend on it but it
  // never reaches back into mcp-host or the high-level settings facade.
  ["@pm-platform/local-config", []],
  ["@pm-platform/sdk", ["@pm-platform/core"]],
  ["@pm-platform/storage", ["@pm-platform/core"]],
  // the embedded adapter implements the Storage SQL port and
  // depends on Storage for the port types only.
  ["@pm-platform/embedded-pg", ["@pm-platform/storage"]],
  ["@pm-platform/mcp", ["@pm-platform/core"]],
  // the host resolves a caller-supplied working directory through
  // the shared local-workspaces library; local-workspaces stays a leaf over
  // local-config, so this edge introduces no cycle.
  [
    "@pm-platform/mcp-host",
    ["@pm-platform/mcp", "@pm-platform/local-config", "@pm-platform/local-workspaces"],
  ],
  ["@pm-platform/local-workspaces", ["@pm-platform/local-config"]],
  // the single local service control facade. It reaches the fixed
  // deployment entry, never Core, Storage, Server or a supervisor of its own.
  ["@pm-platform/local-service", ["@pm-platform/local-config"]],
  ["@pm-platform/ai", ["@pm-platform/core"]],
  [
    "@pm-platform/server",
    [
      "@pm-platform/core",
      "@pm-platform/storage",
      "@pm-platform/embedded-pg",
      "@pm-platform/mcp",
      "@pm-platform/ai",
    ],
  ],
  ["@pm-platform/console", ["@pm-platform/sdk"]],
  [
    "@pm-platform/cli",
    [
      "@pm-platform/local-config",
      "@pm-platform/local-service",
      "@pm-platform/local-workspaces",
      "@pm-platform/mcp-host",
      "@pm-platform/plugin-settings",
      "@pm-platform/sdk",
    ],
  ],
  // Settings surfaces need the same credential/roster operations; the shared
  // package owns them so no adapter writes credential files itself.
  [
    "@pm-platform/plugin-settings",
    ["@pm-platform/mcp-host", "@pm-platform/local-config"],
  ],
];

export const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export type DependencyField = (typeof DEPENDENCY_FIELDS)[number];

export interface DeclaredDependency {
  readonly field: DependencyField;
  readonly name: string;
  readonly spec: string;
}

export function allowedTargets(packageName: string): readonly string[] {
  const edge = ALLOWED_EDGE_LIST.find(([from]) => from === packageName);
  return edge === undefined ? [] : edge[1];
}

export function isProductionPackage(pkg: PackageInfo): boolean {
  return (
    pkg.kind === "library" || pkg.kind === "app" || pkg.kind === "plugin"
  );
}

function classifyPackage(dir: string): PackageKind {
  if (dir.startsWith("tests/")) {
    return "test";
  }
  if (dir.startsWith("packages/")) {
    return "library";
  }
  if (dir.startsWith("apps/")) {
    return "app";
  }
  if (dir.startsWith("plugins/")) {
    return "plugin";
  }
  return "other";
}

interface WorkspaceGlobRead {
  readonly globs: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
}

function readWorkspaceGlobs(root: string): WorkspaceGlobRead {
  const configPath = join(root, "pnpm-workspace.yaml");
  if (!existsSync(configPath)) {
    return {
      globs: [],
      diagnostics: [
        makeDiagnostic(
          "workspace-config-missing",
          "pnpm-workspace.yaml is required for workspace discovery.",
          "pnpm-workspace.yaml",
        ),
      ],
    };
  }

  const globs: string[] = [];
  let inPackagesSection = false;

  for (const line of readTextFile(configPath).split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!inPackagesSection) {
      if (/^packages\s*:\s*$/u.test(trimmed)) {
        inPackagesSection = true;
      }
      continue;
    }
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const listItem = /^\s*-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/u.exec(line);
    if (listItem === null) {
      if (/^\S/u.test(line)) {
        break;
      }
      continue;
    }
    const glob = listItem[1]?.trim();
    if (glob !== undefined && glob.length > 0) {
      globs.push(glob);
    }
  }

  if (globs.length === 0) {
    return {
      globs,
      diagnostics: [
        makeDiagnostic(
          "workspace-globs-missing",
          "pnpm-workspace.yaml does not declare any package globs.",
          "pnpm-workspace.yaml",
        ),
      ],
    };
  }

  return { globs, diagnostics: [] };
}

export function discoverWorkspace(root: string): WorkspaceInfo {
  const globRead = readWorkspaceGlobs(root);
  const diagnostics: Diagnostic[] = [...globRead.diagnostics];
  const packageDirectories = new Set<string>();

  for (const glob of globRead.globs) {
    for (const directory of expandGlob(root, glob, {
      includeDirectories: true,
    })) {
      if (existsSync(join(directory, "package.json"))) {
        packageDirectories.add(directory);
      }
    }
  }

  const packages: PackageInfo[] = [];
  const byName = new Map<string, PackageInfo>();

  for (const absoluteDir of [...packageDirectories].sort()) {
    const dir = relativePosix(root, absoluteDir);
    const manifestPath = `${dir}/package.json`;
    let manifestValue: unknown;
    try {
      manifestValue = readJsonFile(join(absoluteDir, "package.json"));
    } catch (error) {
      diagnostics.push(
        makeDiagnostic(
          "package-manifest-unreadable",
          `Could not read package.json: ${error instanceof Error ? error.message : String(error)}`,
          manifestPath,
        ),
      );
      continue;
    }
    if (!isRecord(manifestValue)) {
      diagnostics.push(
        makeDiagnostic(
          "package-manifest-invalid",
          "package.json must contain a JSON object.",
          manifestPath,
        ),
      );
      continue;
    }
    const name = getString(manifestValue, "name");
    if (name === undefined || name.length === 0) {
      diagnostics.push(
        makeDiagnostic(
          "package-name-missing",
          "package.json must declare a non-empty name.",
          manifestPath,
        ),
      );
      continue;
    }
    if (byName.has(name)) {
      diagnostics.push(
        makeDiagnostic(
          "package-name-duplicate",
          `Package name ${name} is already declared by ${byName.get(name)?.dir ?? "another directory"}.`,
          manifestPath,
        ),
      );
      continue;
    }
    const pkg: PackageInfo = {
      dir,
      absDir: absoluteDir,
      name,
      kind: classifyPackage(dir),
      manifest: manifestValue,
    };
    packages.push(pkg);
    byName.set(name, pkg);
  }

  packages.sort((left, right) => left.dir.localeCompare(right.dir));

  return {
    root,
    globs: globRead.globs,
    packages,
    byName,
    diagnostics,
  };
}

export function declaredDependencies(
  pkg: PackageInfo,
): readonly DeclaredDependency[] {
  const dependencies: DeclaredDependency[] = [];
  for (const field of DEPENDENCY_FIELDS) {
    const value = pkg.manifest[field];
    if (!isRecord(value)) {
      continue;
    }
    for (const [name, spec] of Object.entries(value)) {
      if (typeof spec === "string") {
        dependencies.push({ field, name, spec });
      }
    }
  }
  return dependencies;
}

export function declaredDependencyFields(
  pkg: PackageInfo,
  internalNames: ReadonlySet<string>,
): ReadonlyMap<string, readonly DependencyField[]> {
  const result = new Map<string, DependencyField[]>();
  for (const dependency of declaredDependencies(pkg)) {
    if (!internalNames.has(dependency.name)) {
      continue;
    }
    const fields = result.get(dependency.name) ?? [];
    fields.push(dependency.field);
    result.set(dependency.name, fields);
  }
  return result;
}

export function validateProductionMapping(
  workspace: WorkspaceInfo,
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const found = new Set<string>();

  for (const pkg of workspace.packages) {
    if (pkg.kind === "test" || pkg.kind === "other") {
      continue;
    }
    const contract = PRODUCTION_CONTRACTS.find(
      (candidate) => candidate.dir === pkg.dir,
    );
    if (contract === undefined) {
      diagnostics.push(
        makeDiagnostic(
          "unexpected-production-package",
          `Production directory ${pkg.dir} is not part of package contract. Update the explicit matrix before adding a package.`,
          `${pkg.dir}/package.json`,
        ),
      );
      continue;
    }
    found.add(contract.dir);
    if (contract.name !== pkg.name) {
      diagnostics.push(
        makeDiagnostic(
          "package-name-mismatch",
          `${pkg.dir} must be named ${contract.name}, found ${pkg.name}.`,
          `${pkg.dir}/package.json`,
        ),
      );
    }
    if (contract.kind !== pkg.kind) {
      diagnostics.push(
        makeDiagnostic(
          "package-kind-mismatch",
          `${pkg.dir} is classified as ${pkg.kind}, expected ${contract.kind}.`,
          `${pkg.dir}/package.json`,
        ),
      );
    }
  }

  for (const contract of PRODUCTION_CONTRACTS) {
    if (!found.has(contract.dir)) {
      diagnostics.push(
        makeDiagnostic(
          "missing-production-package",
          `Package contract requires ${contract.dir} (${contract.name}), but it was not discovered through pnpm-workspace.yaml.`,
          `${contract.dir}/package.json`,
        ),
      );
    }
  }

  return diagnostics;
}

export interface InternalGraph {
  readonly nodes: readonly string[];
  readonly edges: ReadonlyMap<string, readonly string[]>;
  readonly edgeCount: number;
}

export function buildInternalGraph(workspace: WorkspaceInfo): InternalGraph {
  const internalNames = new Set(workspace.packages.map((pkg) => pkg.name));
  const edges = new Map<string, readonly string[]>();
  let edgeCount = 0;

  for (const pkg of workspace.packages) {
    const targets = new Set<string>();
    for (const dependency of declaredDependencies(pkg)) {
      if (internalNames.has(dependency.name)) {
        targets.add(dependency.name);
      }
    }
    const sortedTargets = [...targets].sort();
    edges.set(pkg.name, sortedTargets);
    edgeCount += sortedTargets.length;
  }

  return {
    nodes: workspace.packages.map((pkg) => pkg.name),
    edges,
    edgeCount,
  };
}

function canonicalCycleKey(cycle: readonly string[]): string {
  const nodes = cycle.slice(0, -1);
  if (nodes.length === 0) {
    return "";
  }
  let smallest = 0;
  for (let index = 1; index < nodes.length; index += 1) {
    if ((nodes[index] ?? "") < (nodes[smallest] ?? "")) {
      smallest = index;
    }
  }
  const rotated = [...nodes.slice(smallest), ...nodes.slice(0, smallest)];
  return rotated.join("\u0000");
}

export function findInternalCycles(
  graph: InternalGraph,
): readonly (readonly string[])[] {
  const state = new Map<string, "white" | "gray" | "black">();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seen = new Set<string>();

  const visit = (node: string): void => {
    state.set(node, "gray");
    stack.push(node);
    for (const next of graph.edges.get(node) ?? []) {
      const nextState = state.get(next) ?? "white";
      if (nextState === "white") {
        visit(next);
      } else if (nextState === "gray") {
        const start = stack.lastIndexOf(next);
        if (start >= 0) {
          const cycle = [...stack.slice(start), next];
          const key = canonicalCycleKey(cycle);
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push(cycle);
          }
        }
      }
    }
    stack.pop();
    state.set(node, "black");
  };

  for (const node of graph.nodes) {
    if ((state.get(node) ?? "white") === "white") {
      visit(node);
    }
  }

  return cycles;
}

export function validateInternalProtocols(
  workspace: WorkspaceInfo,
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const internalNames = new Set(workspace.packages.map((pkg) => pkg.name));

  for (const pkg of workspace.packages) {
    for (const dependency of declaredDependencies(pkg)) {
      const manifestPath = `${pkg.dir}/package.json`;
      if (internalNames.has(dependency.name)) {
        if (dependency.spec !== "workspace:*") {
          diagnostics.push(
            makeDiagnostic(
              "internal-workspace-protocol",
              `${pkg.name} declares ${dependency.name} as "${dependency.spec}" in ${dependency.field}; internal dependencies must use exactly "workspace:*".`,
              manifestPath,
            ),
          );
        }
        continue;
      }
      if (dependency.name.startsWith("@pm-platform/")) {
        diagnostics.push(
          makeDiagnostic(
            "unknown-workspace-dependency",
            `${pkg.name} declares ${dependency.name}, but no workspace package with that name was discovered.`,
            manifestPath,
          ),
        );
      }
    }
  }

  return diagnostics;
}
