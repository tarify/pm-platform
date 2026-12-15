import { defineConfig } from "vitest/config";

// Opt-in full integration suite: the default test:integration run skips
// PM_INTEGRATION_HEAVY-gated scenarios (restart, migration and recovery edge
// matrices) to stay fast; this config runs every scenario in the layer.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", ".ai-project/**"],
    passWithNoTests: false,
    maxWorkers: 4,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: { PM_INTEGRATION_HEAVY: "1" },
  },
});
