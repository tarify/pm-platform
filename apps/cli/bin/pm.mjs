#!/usr/bin/env node
/**
 * Thin executable adapter. All logic lives in dist/index.js so stdout stays a
 * single contract: human text, one JSON document, or MCP protocol frames only.
 */
import { execute } from "../dist/index.js";

let mcpSession = null;
const output = await execute(process.argv.slice(2), {
  onMcp(session) {
    mcpSession = session;
  },
});
if (output.stdout.length > 0) {
  process.stdout.write(output.stdout);
}
if (output.stderr.length > 0) {
  process.stderr.write(output.stderr);
}
process.exitCode = output.exitCode;

if (mcpSession !== null) {
  let closing = false;
  const close = () => {
    if (closing) {
      return;
    }
    closing = true;
    void mcpSession.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.stdin.once("end", close);
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) {
    process.once(signal, close);
  }
}
