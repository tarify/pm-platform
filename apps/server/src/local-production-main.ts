/** Executable entry for I025; logs never include the loaded secret configuration. */
import { StorageError } from "@pm-platform/storage";
import {
  LocalConfigurationError,
  isLoopbackHost,
  readLocalProductionConfig,
} from "./local-config.js";
import { createLocalProductionRuntime } from "./local-production.js";
import type { LocalProductionRuntime } from "./local-production.js";

function safeStartupMessage(error: unknown): string {
  if (error instanceof LocalConfigurationError || error instanceof StorageError) {
    return error.message;
  }
  if (
    error instanceof Error &&
    (error.message === "Another local PM server is already running." ||
      error.message.startsWith("The local PM server lock is"))
  ) {
    return error.message;
  }
  return "Local PM startup failed. Check PostgreSQL, the Console build and local file permissions.";
}

async function closeRuntime(runtime: LocalProductionRuntime): Promise<void> {
  try {
    await runtime.close();
  } catch {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  if (args.size > 1 || [...args].some((arg) => !["--stdio", "--migrate"].includes(arg))) {
    throw new LocalConfigurationError(
      "Usage: local-production-main [--stdio | --migrate].",
    );
  }
  const stdio = args.has("--stdio");
  const migrateOnly = args.has("--migrate");
  const config = readLocalProductionConfig();
  const runtime = await createLocalProductionRuntime(config, {
    processLock: !stdio && !migrateOnly,
  });

  if (migrateOnly) {
    process.stdout.write(`${JSON.stringify({
      status: "migrated",
      currentVersion: runtime.migration.currentVersion,
      appliedVersions: runtime.migration.appliedVersions,
    })}\n`);
    await closeRuntime(runtime);
    return;
  }

  if (stdio) {
    const mcp = runtime.createStdioServer();
    mcp.start();
    let closing = false;
    const close = (): void => {
      if (closing) {
        return;
      }
      closing = true;
      void mcp.close().then(() => closeRuntime(runtime));
    };
    process.stdin.once("end", close);
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
      process.once(signal, close);
    }
    return;
  }

  await runtime.listen();
  // Report the actual transport and access scope; no secret is printed.
  const scheme = config.tls === null ? "http" : "https";
  const scope =
    isLoopbackHost(config.host) && !config.remoteConsole.enabled
      ? "loopback only"
      : "remote access enabled";
  process.stdout.write(
    `PM Platform is ready at ${scheme}://${config.host}:${String(config.port)} (${scope}).\n`,
  );
  let closing = false;
  const close = (): void => {
    if (closing) {
      return;
    }
    closing = true;
    void closeRuntime(runtime);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
    process.once(signal, close);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`PM Platform: ${safeStartupMessage(error)}\n`);
  process.exitCode = 1;
});
