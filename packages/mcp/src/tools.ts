/**
 * PM MCP tool catalogue and server-side registry (MCP).
 *
 * The pure definitions live in `tool-definitions.ts` so host adapters can read
 * the same catalogue without importing the executor or PM Core.
 */
import type {
  McpApplication,
  McpAuthorizationDenialObserver,
  McpErrorMapper,
  McpToolRegistry,
} from "./types.js";
import { createPmToolRegistry as createRegistry } from "./executor.js";

export { PM_MCP_TOOLS } from "./tool-definitions.js";

/**
 * Creates the tool registry used by both the stdio and HTTP MCP transports.
 * The registry is transport-independent: it receives a trusted request context
 * and only calls the injected `McpApplication` port.
 */
export function createPmToolRegistry(
  application: McpApplication,
  errorMapper: McpErrorMapper,
  onAuthorizationDenied?: McpAuthorizationDenialObserver,
): McpToolRegistry {
  return onAuthorizationDenied === undefined
    ? createRegistry(application, errorMapper)
    : createRegistry(application, errorMapper, onAuthorizationDenied);
}
