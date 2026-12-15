import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "plugins/*/src/**/*.test.ts",
      "tests/contract/**/*.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/dist/**", ".ai-project/**"],
    passWithNoTests: true,
  },
});
