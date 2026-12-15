/**
 * `pm connection` — remote PM service connections (connection profiles).
 *
 * A connection profile is the origin a credential belongs to plus the
 * metadata a host needs to name it. This command manages that metadata only:
 * credentials are never accepted through argv and are created exclusively by
 * `pm auth login` (or by the agent-credential flow), so a connection without a
 * credential is a registered-but-not-logged-in target.
 *
 * Remote origins are forced to `https://` root paths (loopback may stay
 * `http://`); registering one is what lets a later browser login target it.
 */
import {
  isLoopbackOrigin,
  listConnections,
  registerConnection,
  removeConnection,
  selectConnection,
  validateServerOrigin,
  type ConnectionView,
} from "@pm-platform/plugin-settings";
import { callPmTool } from "@pm-platform/mcp-host";
import { CLI_EXIT } from "./contract.js";
import type { CliExitCode } from "./contract.js";
import { formatConnectionList } from "./format.js";

/** The actions this command exposes. */
export const CONNECTION_ACTIONS = ["add", "list", "test", "use", "remove"] as const;

export type ConnectionAction = (typeof CONNECTION_ACTIONS)[number];

export interface ConnectionDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}

/** One connection as every document renders it; never a secret. */
export interface ConnectionDocument {
  readonly name: string;
  readonly label: string;
  readonly serverUrl: string;
  readonly agentId: string | null;
  readonly mode: string;
  /** Prefix half of the credential; empty when no credential is stored. */
  readonly credentialId: string;
  readonly hasCredential: boolean;
  readonly active: boolean;
  /** Local deployment route selected together with this connection. */
  readonly deploymentMode: "solo" | "team";
  readonly loopback: boolean;
  readonly projectIds: readonly string[];
}

function toDocument(connection: ConnectionView): ConnectionDocument {
  const hasCredential = connection.credentialId.length > 0;
  return {
    name: connection.name,
    label: connection.label,
    serverUrl: connection.serverUrl,
    agentId: connection.agentId,
    mode: connection.mode,
    credentialId: connection.credentialId,
    hasCredential,
    active: connection.active,
    deploymentMode: connection.deploymentMode,
    loopback: isLoopbackOrigin(connection.serverUrl),
    projectIds: connection.projectIds,
  };
}

export interface ConnectionTestResult {
  readonly name: string;
  readonly serverUrl: string;
  readonly ok: boolean;
  readonly detail: string;
}

/**
 * Tests one connection with a real `/mcp` initialize exchange.
 *
 * The credential is re-read from the local credential file by mcp-host for
 * every call, so the test exercises exactly what a host would do. A running
 * server that refuses the credential is reported as "reachable but
 * unauthenticated" instead of an opaque failure.
 */
export async function testConnection(
  connection: ConnectionView,
  deps: ConnectionDeps = {},
): Promise<ConnectionTestResult> {
  const base = { name: connection.name, serverUrl: connection.serverUrl };
  if (connection.credentialId.length === 0) {
    return {
      ...base,
      ok: false,
      detail: "该连接尚未建立凭据；请先执行 pm auth login --server <url>。",
    };
  }
  if (connection.mode === "user-credential") {
    if (connection.agentId === null) {
      return {
        ...base,
        ok: false,
        detail: "该连接的用户凭据缺少 agent 绑定；请重新执行 pm auth login。",
      };
    }
    if (!connection.active) {
      return {
        ...base,
        ok: false,
        detail: "该连接不是当前生效的 profile；pm connection test 只能验证生效凭据。",
      };
    }
  }
  const env = deps.env ?? process.env;
  try {
    // `pm_get_project` is readable without a project id: the server answers
    // with the project snapshot of the credential's own context, so this is
    // a genuine authenticated exchange and nothing is written.
    await callPmTool("pm_get_project", {}, {
      env,
      requestId: "pm-connection-test",
      ...(deps.fetchImpl === undefined ? {} : { fetchImplementation: deps.fetchImpl }),
    });
    return { ...base, ok: true, detail: "连接与凭据均可用。" };
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "McpHostError"
        ? ((error as Error & { readonly reason?: unknown }).reason ?? null)
        : null;
    if (reason === "PM_SERVICE_UNAVAILABLE") {
      return {
        ...base,
        ok: false,
        detail: "无法连接 PM 服务；请确认地址、服务状态与网络。",
      };
    }
    if (reason === "AGENT_CREDENTIAL_REJECTED") {
      return {
        ...base,
        ok: false,
        detail: "服务可达，但凭据被拒绝；请重新执行 pm auth login。",
      };
    }
    // A business-level rejection still proves the transport and credential
    // were accepted; the response body is never echoed.
    return { ...base, ok: true, detail: "连接与凭据可用（服务返回业务性响应）。" };
  }
}

export interface ConnectionRunResult {
  readonly action: ConnectionAction;
  readonly connection: ConnectionDocument | null;
  readonly connections: readonly ConnectionDocument[];
  readonly test: ConnectionTestResult | null;
  readonly message: string;
  readonly exitCode: CliExitCode;
}

/** Runs one `pm connection` action. */
export async function runConnectionAction(
  action: ConnectionAction,
  input: {
    readonly serverUrl?: string | null;
    readonly label?: string | null;
    readonly name?: string | null;
    readonly deploymentMode?: "solo" | "team" | null;
  },
  deps: ConnectionDeps = {},
): Promise<ConnectionRunResult> {
  const env = deps.env ?? process.env;
  const all = (): ConnectionDocument[] => listConnections(env).map(toDocument);
  if (action === "add") {
    const connection = await registerConnection(env, {
      serverUrl: input.serverUrl,
      label: input.label ?? null,
    });
    return {
      action,
      connection: toDocument(connection),
      connections: all(),
      test: null,
      message: connection.credentialId.length === 0
        ? `已登记连接 ${connection.label}（${connection.serverUrl}）。下一步：pm auth login --server ${connection.serverUrl}`
        : `连接 ${connection.label} 已存在。`,
      exitCode: CLI_EXIT.ok,
    };
  }
  if (action === "list") {
    return {
      action,
      connection: null,
      connections: all(),
      test: null,
      message: "已登记的连接：",
      exitCode: CLI_EXIT.ok,
    };
  }
  if (action === "test") {
    const wanted = input.name ?? null;
    const targets =
      wanted === null
        ? listConnections(env).filter((connection) => connection.active)
        : listConnections(env).filter(
            (connection) =>
              connection.profileId === wanted || connection.label === wanted,
          );
    if (targets.length === 0) {
      return {
        action,
        connection: null,
        connections: all(),
        test: null,
        message:
          wanted === null
            ? "没有生效的连接；请先执行 pm auth login 或 pm connection add。"
            : `连接不存在：${wanted}`,
        exitCode: CLI_EXIT.config,
      };
    }
    if (targets.length > 1) {
      return {
        action,
        connection: null,
        connections: all(),
        test: null,
        message: `连接名称「${wanted ?? ""}」不唯一；请改用 profile id。`,
        exitCode: CLI_EXIT.config,
      };
    }
    const target = targets[0] as ConnectionView;
    const result = await testConnection(target, deps);
    return {
      action,
      connection: toDocument(target),
      connections: all(),
      test: result,
      message: result.detail,
      exitCode: result.ok ? CLI_EXIT.ok : CLI_EXIT.connection,
    };
  }
  if (action === "use") {
    const connection = await selectConnection(env, {
      name: input.name,
      ...(input.deploymentMode === undefined || input.deploymentMode === null
        ? {}
        : { deploymentMode: input.deploymentMode }),
    });
    return {
      action,
      connection: toDocument(connection),
      connections: all(),
      test: null,
      message: `已选择连接 ${connection.label}（${connection.serverUrl}，${connection.deploymentMode} 模式）。当前模式与连接由这一次选择同时生效。`,
      exitCode: CLI_EXIT.ok,
    };
  }
  const result = await removeConnection(env, input.name);
  return {
    action,
    connection: toDocument(result.removed),
    connections: result.remaining.map(toDocument),
    test: null,
    message: `已移除连接 ${result.removed.label}（${result.removed.serverUrl}）。`,
    exitCode: CLI_EXIT.ok,
  };
}

/** The single document `pm connection... --json` prints. */
export function connectionRunDto(result: ConnectionRunResult): Record<string, unknown> {
  return {
    action: result.action,
    connection: result.connection,
    connections: result.connections,
    test: result.test,
  };
}

/** One Chinese human document for a connection action. */
export function formatConnectionResult(result: ConnectionRunResult): string {
  const lines: string[] = [];
  if (result.action === "list") {
    return formatConnectionList(result.connections);
  }
  lines.push(`PM 服务连接（${result.action}）`, result.message);
  if (result.test !== null) {
    lines.push(
      `结果：${result.test.ok ? "可用" : "不可用"}`,
      `地址：${result.test.serverUrl}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Validates a URL with the shared policy; throws a rejected-origin error. */
export function assertConnectionUrl(serverUrl: unknown): string {
  return validateServerOrigin(serverUrl, { allowedOrigins: [] }).serverUrl;
}
