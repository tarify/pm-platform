/**
 * Executable entry for the solo deployment profile (Solo).
 *
 * The process migrates, bootstraps the solo identity, listens on loopback
 * and then waits for a termination signal. Shutdown is bounded: the listener
 * stops, the embedded database is closed (which releases the data directory
 * lock) and the state file is removed. A shutdown that does not finish in
 * time exits with a non-zero status instead of hanging.
 */
import { EmbeddedPgError } from "@pm-platform/embedded-pg";
import { StorageError } from "@pm-platform/storage";
import { SoloConfigurationError, readSoloConfig } from "./solo-config.js";
import { createSoloRuntime } from "./solo.js";

const CLOSE_TIMEOUT_MS = 15_000;

/** Startup and shutdown messages never contain a path, a token or a query. */
function safeMessage(error: unknown): string {
  if (
    error instanceof SoloConfigurationError ||
    error instanceof StorageError ||
    error instanceof EmbeddedPgError
  ) {
    return error.message;
  }
  return "PM Solo could not start. Check the data directory, the port and the Console build.";
}

async function main(): Promise<void> {
  const config = readSoloConfig();
  const runtime = await createSoloRuntime(config);
  await runtime.listen();
  process.stdout.write(
    `PM Solo is ready at ${runtime.url} (loopback only). Project ${runtime.projectId}.\n`,
  );

  let closing = false;
  const close = (): void => {
    if (closing) {
      return;
    }
    closing = true;
    const timer = setTimeout(() => {
      process.stderr.write("PM Solo: shutdown did not finish in time.\n");
      process.exit(1);
    }, CLOSE_TIMEOUT_MS);
    timer.unref();
    void runtime.close().then(
      () => {
        clearTimeout(timer);
        process.exitCode = 0;
      },
      (error: unknown) => {
        clearTimeout(timer);
        process.stderr.write(`PM Solo: shutdown failed. ${safeMessage(error)}\n`);
        process.exitCode = 1;
      },
    );
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
    process.once(signal, close);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`PM Solo: ${safeMessage(error)}\n`);
  process.exitCode = 1;
});
