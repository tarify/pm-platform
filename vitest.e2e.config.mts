import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/e2e/**/*.test.ts"],
    environment: "happy-dom",
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    exclude: ["**/node_modules/**", "**/dist/**", ".ai-project/**"],
    passWithNoTests: false,
  },
});
