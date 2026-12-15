/**
 * Human documents for the local access CLI commands.
 *
 * Kept apart from the command logic so the CLI contract stays testable as
 * data: every formatter here is a pure function of a non-secret result, and no
 * result passed to it ever carries a credential — only the credential id.
 */
import type { CliExitCode } from "./contract.js";
import type { ConnectionDocument } from "./connection.js";

/** One Chinese document for `pm connection list`. */
export function formatConnectionList(
  connections: readonly ConnectionDocument[],
): string {
  const lines = ["PM 服务连接（list）"];
  if (connections.length === 0) {
    lines.push("已登记连接：无（使用 pm connection add --url <url> 登记）");
    return `${lines.join("\n")}\n`;
  }
  lines.push(`已登记连接（${String(connections.length)}）：`);
  for (const connection of connections) {
    const credential =
      connection.credentialId.length > 0
        ? `${connection.credentialId}${
            connection.agentId === null ? "" : ` / ${connection.agentId}`
          }`
        : "未建立凭据（请执行 pm auth login）";
    lines.push(
      `  ${connection.active ? "*" : "-"} ${connection.name}  ${connection.label}  [${connection.deploymentMode}]  ${connection.serverUrl}  ${credential}`,
    );
  }
  lines.push("凭据只由 pm auth login 建立，且不在终端回显。");
  return `${lines.join("\n")}\n`;
}

/** The exit code a command error carries, or the fallback. */
export function exitCodeOf(error: unknown, fallback: CliExitCode): CliExitCode {
  const candidate = (error as { readonly exitCode?: unknown } | null)?.exitCode;
  return typeof candidate === "number" ? (candidate as CliExitCode) : fallback;
}
