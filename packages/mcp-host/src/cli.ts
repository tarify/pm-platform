import { checkAgentStatus, createMcpHostProxy } from "./proxy.js";

function usage(): string {
  return "Usage: main [--status]";
}

function readArguments(args: readonly string[]): { readonly status: boolean } {
  let status = false;
  for (const argument of args) {
    if (argument === "--status" && !status) {
      status = true;
      continue;
    }
    throw new Error(usage());
  }
  return { status };
}

/**
 * The shared stdio host entry point. Project bindings belong to the
 * repository-side `.pm/project.json` and are managed by the product CLI
 * (`pm project`); this host only serves MCP or reports its connection status.
 */
export async function runMcpHostCli(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const parsed = readArguments(args);
    if (parsed.status) {
      const result = await checkAgentStatus();
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    const proxy = createMcpHostProxy();
    proxy.start();
    let closing = false;
    const close = (): void => {
      if (closing) {
        return;
      }
      closing = true;
      void proxy.close().catch(() => {
        process.exitCode = 1;
      });
    };
    process.stdin.once("end", close);
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
      process.once(signal, close);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown PM MCP host error.";
    process.stderr.write(`PM Platform MCP host: ${message}\n`);
    process.exitCode = 1;
  }
}
