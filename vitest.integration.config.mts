import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", ".ai-project/**"],
    passWithNoTests: false,
    // PGlite fixtures each run migrations and a real database. Unbounded file
    // parallelism starves beforeEach hooks without proving extra concurrency.
    maxWorkers: 4,
    hookTimeout: 30_000,
  },
});
