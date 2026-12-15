import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBoundaryChecks } from "../../scripts/quality/lib/boundaries.mts";
import { extractSourceImports } from "../../scripts/quality/lib/imports.mts";
import {
  checkBuildArtifacts,
  checkBuildConfiguration,
  validateCommonManifest,
  validateLibraryManifest,
} from "../../scripts/quality/lib/packages.mts";
import { runSensitiveChecks } from "../../scripts/quality/lib/sensitive.mts";
import { checkTestDiscovery } from "../../scripts/quality/lib/test-discovery.mts";
import type { PackageInfo } from "../../scripts/quality/lib/workspace.mts";

const tempRoots: string[] = [];

function createTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pm-quality-gates-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeFixture(
  root: string,
  relativePath: string,
  contents: string,
): void {
  const absolutePath = join(root, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, contents, "utf8");
}

function writeJsonFixture(
  root: string,
  relativePath: string,
  value: Record<string, unknown>,
): void {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new Error(`Could not serialize ${relativePath}.`);
  }
  writeFixture(root, relativePath, `${serialized}\n`);
}

const NODE_ENGINE = "^22.13.0 || ^24.0.0 || >=26.0.0";

function baseManifest(name: string): Record<string, unknown> {
  return {
    name,
    version: "0.0.0",
    private: true,
    type: "module",
    engines: { node: NODE_ENGINE },
  };
}

function libraryManifest(
  name: string,
  dependencies: Readonly<Record<string, string>> = {},
): Record<string, unknown> {
  const manifest: Record<string, unknown> = {
    ...baseManifest(name),
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
        default: "./dist/index.js",
      },
    },
    files: ["dist"],
    sideEffects: false,
  };
  if (Object.keys(dependencies).length > 0) {
    manifest["dependencies"] = dependencies;
  }
  return manifest;
}

function appManifest(
  name: string,
  dependencies: Readonly<Record<string, string>> = {},
): Record<string, unknown> {
  const manifest = baseManifest(name);
  if (Object.keys(dependencies).length > 0) {
    manifest["dependencies"] = dependencies;
  }
  return manifest;
}

interface FixturePackage {
  readonly dir: string;
  readonly name: string;
  readonly kind: "library" | "app" | "plugin";
  readonly dependencies: readonly string[];
}

const FIXTURE_PACKAGES: readonly FixturePackage[] = [
  {
    dir: "packages/local-config",
    name: "@pm-platform/local-config",
    kind: "library",
    dependencies: [],
  },
  {
    dir: "packages/core",
    name: "@pm-platform/core",
    kind: "library",
    dependencies: [],
  },
  {
    dir: "packages/storage",
    name: "@pm-platform/storage",
    kind: "library",
    dependencies: ["@pm-platform/core"],
  },
  {
    // the embedded PostgreSQL adapter implements the Storage SQL
    // port and depends on Storage for the port types only.
    dir: "packages/embedded-pg",
    name: "@pm-platform/embedded-pg",
    kind: "library",
    dependencies: ["@pm-platform/storage"],
  },
  {
    dir: "packages/mcp",
    name: "@pm-platform/mcp",
    kind: "library",
    dependencies: ["@pm-platform/core"],
  },
  {
    dir: "packages/mcp-host",
    name: "@pm-platform/mcp-host",
    kind: "library",
    dependencies: [
      "@pm-platform/local-config",
      "@pm-platform/local-workspaces",
      "@pm-platform/mcp",
    ],
  },
  {
    dir: "packages/local-workspaces",
    name: "@pm-platform/local-workspaces",
    kind: "library",
    dependencies: ["@pm-platform/local-config"],
  },
  {
    // the shared local service control facade. It is a leaf over
    // the low-layer local configuration and never reaches Core/Storage.
    dir: "packages/local-service",
    name: "@pm-platform/local-service",
    kind: "library",
    dependencies: ["@pm-platform/local-config"],
  },
  {
    dir: "packages/plugin-settings",
    name: "@pm-platform/plugin-settings",
    kind: "library",
    dependencies: ["@pm-platform/local-config", "@pm-platform/mcp-host"],
  },
  {
    dir: "packages/sdk",
    name: "@pm-platform/sdk",
    kind: "library",
    dependencies: ["@pm-platform/core"],
  },
  {
    dir: "packages/ai",
    name: "@pm-platform/ai",
    kind: "library",
    dependencies: ["@pm-platform/core"],
  },
  {
    dir: "apps/server",
    name: "@pm-platform/server",
    kind: "app",
    dependencies: [
      "@pm-platform/core",
      "@pm-platform/storage",
      "@pm-platform/mcp",
      "@pm-platform/ai",
    ],
  },
  {
    dir: "apps/console",
    name: "@pm-platform/console",
    kind: "app",
    dependencies: ["@pm-platform/sdk"],
  },
  {
    dir: "apps/cli",
    name: "@pm-platform/cli",
    kind: "app",
    dependencies: [
      "@pm-platform/local-config",
      "@pm-platform/local-service",
      "@pm-platform/local-workspaces",
      "@pm-platform/mcp-host",
      "@pm-platform/plugin-settings",
      "@pm-platform/sdk",
    ],
  },
];

function dependencyMap(
  dependencies: readonly string[],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const dependency of dependencies) {
    result[dependency] = "workspace:*";
  }
  return result;
}

function createProductionWorkspace(root: string): void {
  writeFixture(
    root,
    "pnpm-workspace.yaml",
    'packages:\n  - "apps/*"\n  - "packages/*"\n  - "plugins/*"\n  - "tests/*"\n',
  );
  for (const pkg of FIXTURE_PACKAGES) {
    const dependencies = dependencyMap(pkg.dependencies);
    writeJsonFixture(
      root,
      `${pkg.dir}/package.json`,
      pkg.kind === "library"
        ? libraryManifest(pkg.name, dependencies)
        : appManifest(pkg.name, dependencies),
    );
    const imports = pkg.dependencies
      .map((dependency) => `import "${dependency}";`)
      .join("\n");
    writeFixture(
      root,
      `${pkg.dir}/src/index.ts`,
      `${imports}${imports.length > 0 ? "\n" : ""}export {};\n`,
    );
  }
}

function ruleIds(diagnostics: readonly { rule: string }[]): readonly string[] {
  return diagnostics.map((diagnostic) => diagnostic.rule);
}

describe("I004 import extraction", () => {
  it("extracts static, type, export, dynamic, import-type and require forms", () => {
    const source = [
      'import value from "pkg-static";',
      'import type { T } from "pkg-type";',
      'export { x } from "pkg-export";',
      'export * as ns from "pkg-export-star-as";',
      'const dynamicImport = import("pkg-dynamic");',
      'type T2 = import("pkg-import-type").T2;',
      'const required = require("pkg-require");',
    ].join("\n");

    const specifiers = extractSourceImports(source).map(
      (entry) => entry.specifier,
    );

    expect(specifiers).toEqual([
      "pkg-static",
      "pkg-type",
      "pkg-export",
      "pkg-export-star-as",
      "pkg-dynamic",
      "pkg-import-type",
      "pkg-require",
    ]);
  });

  it("parses TSX syntax when given a .tsx file name", () => {
    const source = [
      'import { core } from "@pm-platform/core";',
      'import "left-pad/feature";',
      "export function View() {",
      "  return <section>{core}</section>;",
      "}",
    ].join("\n");

    const specifiers = extractSourceImports(source, "component.tsx").map(
      (entry) => entry.specifier,
    );

    expect(specifiers).toEqual(["@pm-platform/core", "left-pad/feature"]);
  });
});

describe("I004 boundary quality gates", () => {
  it("accepts package contract baseline workspace", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);

    const result = runBoundaryChecks(root);

    expect(result.diagnostics).toEqual([]);
    expect(result.stats.workspacePackages).toBe(14);
    expect(result.stats.productionPackages).toBe(14);
    expect(result.stats.workspaceImportEdges).toBe(23);
    expect(result.stats.manifestEdges).toBe(23);
    expect(result.stats.cycles).toBe(0);
  });

  it("rejects a forbidden import direction", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);
    writeJsonFixture(
      root,
      "packages/storage/package.json",
      libraryManifest("@pm-platform/storage", {
        "@pm-platform/core": "workspace:*",
        "@pm-platform/ai": "workspace:*",
      }),
    );
    writeFixture(
      root,
      "packages/storage/src/index.ts",
      'import "@pm-platform/core";\nimport "@pm-platform/ai";\nexport {};\n',
    );

    const rules = ruleIds(runBoundaryChecks(root).diagnostics);

    expect(rules).toContain("forbidden-import-direction");
    expect(rules).toContain("forbidden-manifest-edge");
  });

  it("rejects ghost and undeclared workspace dependencies", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);
    writeFixture(
      root,
      "packages/sdk/src/index.ts",
      'import "@pm-platform/core";\nimport "left-pad";\nexport {};\n',
    );
    writeJsonFixture(
      root,
      "apps/server/package.json",
      appManifest("@pm-platform/server", {
        "@pm-platform/storage": "workspace:*",
        "@pm-platform/mcp": "workspace:*",
        "@pm-platform/ai": "workspace:*",
      }),
    );

    const rules = ruleIds(runBoundaryChecks(root).diagnostics);

    expect(rules).toContain("ghost-dependency");
    expect(rules).toContain("undeclared-workspace-dependency");
  });

  it("accepts declared unscoped and scoped external subpath imports", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);
    writeJsonFixture(
      root,
      "packages/sdk/package.json",
      libraryManifest("@pm-platform/sdk", {
        "@pm-platform/core": "workspace:*",
        "left-pad": "1.3.0",
        "@scope/pkg": "2.0.0",
      }),
    );
    writeFixture(
      root,
      "packages/sdk/src/index.ts",
      'import "@pm-platform/core";\nimport "left-pad/feature";\nimport "@scope/pkg/feature";\nexport {};\n',
    );

    const result = runBoundaryChecks(root);

    expect(result.diagnostics).toEqual([]);
    expect(result.stats.workspaceImportEdges).toBe(23);
  });

  it("scans TSX production files for forbidden workspace imports", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);
    writeJsonFixture(
      root,
      "packages/sdk/package.json",
      libraryManifest("@pm-platform/sdk", {
        "@pm-platform/core": "workspace:*",
        "@pm-platform/storage": "workspace:*",
      }),
    );
    writeFixture(
      root,
      "packages/sdk/src/component.tsx",
      'import "@pm-platform/storage";\nexport function View() { return <div />; }\n',
    );

    const result = runBoundaryChecks(root);

    expect(result.stats.sourceFiles).toBe(15);
    expect(ruleIds(result.diagnostics)).toContain(
      "forbidden-import-direction",
    );
  });

  it("rejects cross-package relative and deep workspace imports", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);
    writeFixture(
      root,
      "packages/sdk/src/index.ts",
      'import "@pm-platform/core";\nimport "../../../packages/core/src/index.js";\nimport "@pm-platform/core/dist/index.js";\nexport {};\n',
    );

    const rules = ruleIds(runBoundaryChecks(root).diagnostics);

    expect(rules).toContain("cross-package-relative-import");
    expect(rules).toContain("deep-workspace-import");
  });

  it("rejects Node builtins imported by core", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);
    writeFixture(
      root,
      "packages/core/src/index.ts",
      'import { readFileSync } from "node:fs";\nimport "path";\nexport {};\n',
    );

    const coreNodeImports = ruleIds(
      runBoundaryChecks(root).diagnostics,
    ).filter((rule) => rule === "core-node-import");

    expect(coreNodeImports).toHaveLength(2);
  });

  it("reports a full manifest dependency cycle path", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);
    writeJsonFixture(
      root,
      "packages/core/package.json",
      libraryManifest("@pm-platform/core", {
        "@pm-platform/sdk": "workspace:*",
      }),
    );

    const result = runBoundaryChecks(root);
    const cycles = result.diagnostics.filter(
      (diagnostic) => diagnostic.rule === "internal-dependency-cycle",
    );

    expect(cycles).toHaveLength(1);
    const cycleMessage = cycles[0]?.message ?? "";
    const cycleMatch = /Manifest dependency cycle: (.+?)\. Internal/u.exec(
      cycleMessage,
    );
    const cyclePath = cycleMatch?.[1]?.split(" -> ") ?? [];
    expect(cyclePath[0]).toBe(cyclePath[cyclePath.length - 1]);
    expect(cyclePath).toContain("@pm-platform/core");
    expect(cyclePath).toContain("@pm-platform/sdk");
    expect(result.stats.cycles).toBe(1);
  });

  it("rejects internal dependencies that are not workspace:*", () => {
    const root = createTempRoot();
    createProductionWorkspace(root);
    writeJsonFixture(
      root,
      "packages/sdk/package.json",
      libraryManifest("@pm-platform/sdk", {
        "@pm-platform/core": "workspace:^",
      }),
    );

    const rules = ruleIds(runBoundaryChecks(root).diagnostics);

    expect(rules).toContain("internal-workspace-protocol");
  });
});

describe("I004 package quality gates", () => {
  it("accepts a valid library manifest and reports contract drift", () => {
    const root = createTempRoot();
    const pkg: PackageInfo = {
      dir: "packages/core",
      absDir: join(root, "packages/core"),
      name: "@pm-platform/core",
      kind: "library",
      manifest: libraryManifest("@pm-platform/core"),
    };

    expect(validateCommonManifest(pkg)).toEqual([]);
    expect(validateLibraryManifest(pkg)).toEqual([]);

    const invalid = libraryManifest("@pm-platform/core");
    invalid["private"] = false;
    invalid["main"] = "./dist/main.js";
    invalid["files"] = ["src"];
    invalid["sideEffects"] = true;
    const invalidPkg: PackageInfo = { ...pkg, manifest: invalid };
    const rules = ruleIds([
      ...validateCommonManifest(invalidPkg),
      ...validateLibraryManifest(invalidPkg),
    ]);

    expect(rules).toContain("manifest-private");
    expect(rules).toContain("library-main");
    expect(rules).toContain("library-files");
    expect(rules).toContain("library-side-effects");
  });

  it("reports missing build artifacts after a skipped build", () => {
    const root = createTempRoot();
    const pkgDir = "packages/core";
    writeJsonFixture(root, `${pkgDir}/tsconfig.build.json`, {
      extends: "./tsconfig.json",
      compilerOptions: {
        noEmit: false,
        composite: true,
        rootDir: "src",
        outDir: "dist",
        tsBuildInfoFile: ".tsbuildinfo",
        declaration: true,
        declarationMap: true,
        sourceMap: true,
      },
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
    });
    const pkg: PackageInfo = {
      dir: pkgDir,
      absDir: join(root, pkgDir),
      name: "@pm-platform/core",
      kind: "library",
      manifest: libraryManifest("@pm-platform/core"),
    };

    const result = checkBuildArtifacts(pkg);

    expect(result.required).toBe(5);
    expect(result.present).toBe(0);
    expect(
      ruleIds(result.diagnostics).filter(
        (rule) => rule === "missing-build-artifact",
      ),
    ).toHaveLength(5);
  });

  it("accepts a real build artifact set and rejects test output in dist", () => {
    const root = createTempRoot();
    const pkgDir = "packages/core";
    writeJsonFixture(root, `${pkgDir}/tsconfig.build.json`, {
      compilerOptions: {
        noEmit: false,
        composite: true,
        rootDir: "src",
        outDir: "dist",
        tsBuildInfoFile: ".tsbuildinfo",
        declaration: true,
        declarationMap: true,
        sourceMap: true,
      },
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
    });
    for (const relativePath of [
      "dist/index.js",
      "dist/index.d.ts",
      "dist/index.d.ts.map",
      "dist/index.js.map",
      ".tsbuildinfo",
    ]) {
      writeFixture(root, `${pkgDir}/${relativePath}`, "");
    }
    const pkg: PackageInfo = {
      dir: pkgDir,
      absDir: join(root, pkgDir),
      name: "@pm-platform/core",
      kind: "library",
      manifest: libraryManifest("@pm-platform/core"),
    };

    const clean = checkBuildArtifacts(pkg);
    expect(clean.diagnostics).toEqual([]);
    expect(clean.present).toBe(5);

    writeFixture(root, `${pkgDir}/dist/index.test.js`, "");
    const withTestArtifact = checkBuildArtifacts(pkg);
    expect(ruleIds(withTestArtifact.diagnostics)).toContain(
      "dist-test-artifact",
    );

    writeFixture(root, `${pkgDir}/dist/views/test-support.js`, "");
    const withFixtureArtifact = checkBuildArtifacts(pkg);
    expect(ruleIds(withFixtureArtifact.diagnostics)).toContain(
      "dist-test-artifact",
    );
  });

  it("rejects absolute or escaping buildinfo paths without counting outside files", () => {
    const root = createTempRoot();
    const pkgDir = "packages/core";
    const buildConfig = (tsBuildInfoFile: string): Record<string, unknown> => ({
      compilerOptions: {
        noEmit: false,
        composite: true,
        rootDir: "src",
        outDir: "dist",
        tsBuildInfoFile,
        declaration: true,
        declarationMap: true,
        sourceMap: true,
      },
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
    });
    writeJsonFixture(
      root,
      `${pkgDir}/tsconfig.build.json`,
      buildConfig("../../outside.tsbuildinfo"),
    );
    for (const relativePath of [
      "dist/index.js",
      "dist/index.d.ts",
      "dist/index.d.ts.map",
      "dist/index.js.map",
    ]) {
      writeFixture(root, `${pkgDir}/${relativePath}`, "");
    }
    writeFixture(root, "outside.tsbuildinfo", "");
    const pkg: PackageInfo = {
      dir: pkgDir,
      absDir: join(root, pkgDir),
      name: "@pm-platform/core",
      kind: "library",
      manifest: libraryManifest("@pm-platform/core"),
    };

    const escaped = checkBuildArtifacts(pkg);
    expect(escaped.required).toBe(4);
    expect(escaped.present).toBe(4);
    expect(ruleIds(escaped.diagnostics)).toContain("build-info-path-invalid");
    expect(ruleIds(checkBuildConfiguration(pkg))).toContain(
      "build-info-path-invalid",
    );

    writeJsonFixture(
      root,
      `${pkgDir}/tsconfig.build.json`,
      buildConfig("C:/outside.tsbuildinfo"),
    );
    const absolute = checkBuildArtifacts(pkg);
    expect(absolute.required).toBe(4);
    expect(absolute.present).toBe(4);
    expect(ruleIds(absolute.diagnostics)).toContain("build-info-path-invalid");
  });
});

describe("I004 sensitive file and PM write boundary gates", () => {
  it("reports env files, key material and production .ai-project writes without leaking contents", () => {
    const root = createTempRoot();
    const privateKeyBlock = [
      "-----BEGIN ",
      "PRIVATE KEY-----",
      "\nplaceholder-secret-body\n",
      "-----END ",
      "PRIVATE KEY-----",
    ].join("");
    writeFixture(root, ".env", "TOKEN=placeholder\n");
    writeFixture(root, ".env.example", "TOKEN=\n");
    writeFixture(root, "certs/server.key", "placeholder\n");
    writeFixture(root, "notes/private.txt", privateKeyBlock);
    writeFixture(
      root,
      "packages/core/src/index.ts",
      'import { writeFileSync } from "node:fs";\nwriteFileSync(".ai-project/project.json", "{}");\nexport {};\n',
    );
    writeFixture(
      root,
      "packages/core/src/read-only.ts",
      'import { readFileSync } from "node:fs";\nreadFileSync(".ai-project/project.json");\n',
    );
    writeFixture(
      root,
      "packages/core/src/legacy-write.ts",
      'import { writeFileSync } from "node:fs";\nwriteFileSync(".ai-project-legacy/file", "x");\n',
    );
    writeFixture(root, ".ai-project/project.json", privateKeyBlock);
    writeFixture(
      root,
      "tests/contract/fixtures/quality-gates/.env",
      "FIXTURE=1\n",
    );

    const result = runSensitiveChecks(root);
    const rules = ruleIds(result.diagnostics);
    const files = result.diagnostics.map((diagnostic) => diagnostic.file);

    expect(rules).toContain("sensitive-env-file");
    expect(rules).toContain("sensitive-key-file");
    expect(rules).toContain("sensitive-private-key");
    expect(rules).toContain("pm-write-boundary");
    expect(files).toContain(".env");
    expect(files).not.toContain(".env.example");
    expect(files).toContain("certs/server.key");
    expect(files).toContain("notes/private.txt");
    expect(files).toContain("packages/core/src/index.ts");
    expect(files).not.toContain("packages/core/src/read-only.ts");
    expect(files).not.toContain("packages/core/src/legacy-write.ts");
    expect(files).not.toContain(".ai-project/project.json");
    expect(files).not.toContain("tests/contract/fixtures/quality-gates/.env");
    expect(
      result.diagnostics.every(
        (diagnostic) => !diagnostic.message.includes("placeholder-secret-body"),
      ),
    ).toBe(true);
  });
});

function writeVitestConfigs(
  root: string,
  integrationPassWithNoTests = false,
): void {
  writeFixture(
    root,
    "vitest.config.mts",
    [
      'import { defineConfig } from "vitest/config";',
      "",
      "export default defineConfig({",
      "  test: {",
      "    include: [",
      '      "packages/*/src/**/*.test.ts",',
      '      "apps/*/src/**/*.test.ts",',
      '      "plugins/*/src/**/*.test.ts",',
      '      "tests/contract/**/*.test.ts",',
      "    ],",
      "    passWithNoTests: true,",
      "  },",
      "});",
      "",
    ].join("\n"),
  );
  writeFixture(
    root,
    "vitest.integration.config.mts",
    [
      'import { defineConfig } from "vitest/config";',
      "",
      "export default defineConfig({",
      "  test: {",
      '    include: ["tests/integration/**/*.test.ts"],',
      `    passWithNoTests: ${integrationPassWithNoTests ? "true" : "false"},`,
      "  },",
      "});",
      "",
    ].join("\n"),
  );
  writeFixture(
    root,
    "vitest.e2e.config.mts",
    [
      'import { defineConfig } from "vitest/config";',
      "",
      "export default defineConfig({",
      "  test: {",
      '    include: ["tests/e2e/**/*.test.ts"],',
      "    passWithNoTests: false,",
      "  },",
      "});",
      "",
    ].join("\n"),
  );
}

describe("I004 test discovery gates", () => {
  it("fails when the contract layer has zero tests", () => {
    const root = createTempRoot();
    writeVitestConfigs(root);

    const result = checkTestDiscovery(root);

    expect(result.layers.contract).toBe(0);
    expect(ruleIds(result.diagnostics)).toContain("contract-tests-required");
  });

  it("allows zero unit tests only while production entries remain empty", () => {
    const root = createTempRoot();
    writeVitestConfigs(root);
    writeFixture(root, "tests/contract/sample.test.ts", "export {};\n");
    writeFixture(root, "packages/core/src/index.ts", "export {};\n");

    const result = checkTestDiscovery(root);

    expect(result.diagnostics).toEqual([]);
    expect(result.bootstrap.active).toBe(true);
    expect(ruleIds(result.warnings)).toContain("unit-tests-bootstrap");
  });

  it("revokes the zero-unit-test bootstrap when production behavior exists", () => {
    const root = createTempRoot();
    writeVitestConfigs(root);
    writeFixture(root, "tests/contract/sample.test.ts", "export {};\n");
    writeFixture(
      root,
      "packages/core/src/index.ts",
      "export const answer = 42;\n",
    );

    const result = checkTestDiscovery(root);

    expect(result.bootstrap.active).toBe(false);
    expect(ruleIds(result.diagnostics)).toContain("unit-tests-required");
  });

  it("revokes the zero-unit-test bootstrap for an extra TSX component", () => {
    const root = createTempRoot();
    writeVitestConfigs(root);
    writeFixture(root, "tests/contract/sample.test.ts", "export {};\n");
    writeFixture(root, "packages/core/src/index.ts", "export {};\n");
    writeFixture(
      root,
      "packages/core/src/component.tsx",
      "export function View() { return <div />; }\n",
    );

    const result = checkTestDiscovery(root);

    expect(result.bootstrap.active).toBe(false);
    expect(ruleIds(result.diagnostics)).toContain("unit-tests-required");
  });

  it("keeps the integration zero-test guard enabled", () => {
    const root = createTempRoot();
    writeVitestConfigs(root, true);
    writeFixture(root, "tests/contract/sample.test.ts", "export {};\n");

    const result = checkTestDiscovery(root);

    expect(ruleIds(result.diagnostics)).toContain("vitest-zero-test-guard");
  });
});
