import { describe, it } from "vitest";

/**
 * Splits the integration layer into a fast default suite and an opt-in full
 * suite. Heavy scenarios (restart/reopen, migration details, long recovery
 * matrices and bounded edge cases) stay in the same files but only run when
 * the full-suite config sets PM_INTEGRATION_HEAVY.
 */
export const HEAVY_SUITE_ENABLED = process.env["PM_INTEGRATION_HEAVY"] === "1";

export const describeHeavy = describe.skipIf(!HEAVY_SUITE_ENABLED);
export const itHeavy = it.skipIf(!HEAVY_SUITE_ENABLED);
