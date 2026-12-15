import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "artifacts/**",
      "**/*.tsbuildinfo",
      ".ai-project/**",
      ".pm-local/**",
      "eslint.config.mjs",
    ],
  },
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ["**/*.ts", "**/*.mts", "**/*.tsx"],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["*.mts"],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@pm-platform/*/src/**", "@pm-platform/*/dist/**"],
              message: "Import only the workspace package public root entry.",
            },
          ],
        },
      ],
    },
  },
  {
    // Build scripts are plain JavaScript with no TypeScript project, so
    // type-aware rules cannot apply to them.
    files: ["**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ["scripts/audit/*.mts"],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ["./scripts/audit/tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["packages/core/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@pm-platform/*/src/**", "@pm-platform/*/dist/**", "node:*", "@pm-platform/*", "../**"],
              message: "Core must remain platform and workspace independent.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/sdk/src/**/*.ts", "apps/console/src/**/*.ts", "apps/console/src/**/*.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@pm-platform/*/src/**", "@pm-platform/*/dist/**", "node:*"],
              message: "Browser-safe packages must not import Node builtins.",
            },
          ],
        },
      ],
    },
  },
);
