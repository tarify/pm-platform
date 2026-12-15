/**
 * CLI command implementations. Each command returns data; none touches
 * process.stdin/stdout or reads a secret from argv (local tooling).
 */
import {
  checkAgentStatus,
  createMcpHostProxy,
  type CheckAgentStatusOptions,
  type CreateMcpHostProxyOptions,
  type HostConnectionStatus,
} from "@pm-platform/mcp-host";
import { capabilityDto } from "./contract.js";

export interface StatusDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImplementation?: typeof fetch;
  readonly readFile?: CheckAgentStatusOptions["readFile"];
  readonly homeDir?: CheckAgentStatusOptions["homeDir"];
}

export interface ServiceProbe {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DoctorReport {
  readonly capabilities: ReturnType<typeof capabilityDto>;
  readonly connection: HostConnectionStatus | null;
  readonly checks: readonly ServiceProbe[];
  readonly ok: boolean;
}

/**
 * Real initialize handshake through the existing mcp-host path. No business
 * commands, no local service control, no actor/tenant parameters.
 */
export async function readStatus(deps: StatusDeps = {}): Promise<HostConnectionStatus> {
  return checkAgentStatus({
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.fetchImplementation === undefined
      ? {}
      : { fetchImplementation: deps.fetchImplementation }),
    ...(deps.readFile === undefined ? {} : { readFile: deps.readFile }),
    ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
  });
}

/**
 * Aggregates configuration and connection diagnostics without mutating
 * anything or automatically repairing it. A failed handshake is reported as a
 * failed check, not as a thrown error, so scripts receive a stable document.
 */
export async function readDoctor(deps: StatusDeps = {}): Promise<DoctorReport> {
  const checks: ServiceProbe[] = [];
  let connection: HostConnectionStatus | null = null;
  try {
    connection = await readStatus(deps);
    checks.push({ name: "connection", ok: true, detail: "initialize 握手成功" });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "未知连接错误";
    checks.push({ name: "connection", ok: false, detail: safeReason(reason) });
  }
  checks.push({
    name: "config",
    ok: true,
    detail: "凭据只从本机配置读取，未从参数接收",
  });
  return {
    capabilities: capabilityDto(),
    connection,
    checks,
    ok: checks.every((check) => check.ok),
  };
}

/** Strips anything that could echo a token from an upstream error. */
function safeReason(reason: string): string {
  if (/uat-|agt-|Bearer|token|secret/iu.test(reason)) {
    return "连接被拒绝或凭据无效（详细信息已脱敏）";
  }
  return reason.slice(0, 200);
}

export interface McpDeps {
  readonly input?: CreateMcpHostProxyOptions["input"];
  readonly output?: CreateMcpHostProxyOptions["output"];
  readonly env?: CreateMcpHostProxyOptions["env"];
  readonly fetchImplementation?: CreateMcpHostProxyOptions["fetchImplementation"];
  readonly readFile?: CreateMcpHostProxyOptions["readFile"];
  readonly homeDir?: CreateMcpHostProxyOptions["homeDir"];
}

/**
 * Starts the standard MCP stdio runtime. Diagnostics are never written here:
 * stdout belongs exclusively to MCP protocol frames.
 */
export function startMcp(deps: McpDeps = {}): { close: () => Promise<void> } {
  const proxy = createMcpHostProxy({
    ...(deps.input === undefined ? {} : { input: deps.input }),
    ...(deps.output === undefined ? {} : { output: deps.output }),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.fetchImplementation === undefined
      ? {}
      : { fetchImplementation: deps.fetchImplementation }),
    ...(deps.readFile === undefined ? {} : { readFile: deps.readFile }),
    ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
  });
  proxy.start();
  return { close: () => proxy.close() };
}
