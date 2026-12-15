/**
 * pm CLI machine-readable output contract (CLI, I130).
 *
 * `execute()` is a pure-ish function: it never writes to process streams and
 * never reads credentials from argv. The thin bin adapter writes the returned
 * stdout/stderr and sets the exit code. This keeps stdout free of diagnostics
 * and makes every command testable as data.
 */

/** Stable exit codes; scripts may rely on these exact numbers. */
export const CLI_EXIT = {
  ok: 0,
  usage: 2,
  config: 3,
  connection: 4,
  service: 5,
  internal: 1,
} as const;

export type CliExitCode = (typeof CLI_EXIT)[keyof typeof CLI_EXIT];

/** Build-time injected product version; package version is the fallback. */
export const PRODUCT_VERSION = "0.11.0-dev";
export const API_CONTRACT_VERSION = 1;

export interface CapabilityDto {
  readonly productVersion: string;
  readonly apiContractVersion: number;
  readonly mcpProtocolVersions: readonly string[];
  readonly features: {
    readonly userCredentials: boolean;
    readonly agentDeclaration: boolean;
  };
}

/** Version/capability DTO never carries tenant, project, actor, or secrets. */
export function capabilityDto(): CapabilityDto {
  return {
    productVersion: PRODUCT_VERSION,
    apiContractVersion: API_CONTRACT_VERSION,
    mcpProtocolVersions: ["2025-06-18"],
    features: {
      userCredentials: true,
      agentDeclaration: true,
    },
  };
}

export interface CliOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: CliExitCode;
}

export function ok(value: unknown, json: boolean): CliOutput {
  return {
    stdout: json
      ? `${JSON.stringify(value, null, 2)}\n`
      : human(value),
    stderr: "",
    exitCode: CLI_EXIT.ok,
  };
}

export function fail(message: string, exitCode: CliExitCode, json: boolean): CliOutput {
  return {
    stdout: "",
    stderr: json
      ? `${JSON.stringify({ error: message, exitCode })}\n`
      : `pm: ${message}\n`,
    exitCode,
  };
}

function human(value: unknown): string {
  if (typeof value === "string") {
    return `${value}\n`;
  }
  return `${JSON.stringify(value, null, 2)}\n`;
}

const USAGE = `pm — PM Platform 本机命令行工具

用法:
  pm --version [--json]          产品、CLI、构建与契约版本
  pm status [--json]             当前 profile、服务/数据库与生效 agent（真实握手）
  pm doctor [--json]             聚合配置、连接与服务诊断（不自动修复）
  pm service status|start|stop|restart [--json]
                                 受管本机服务状态与控制（仅回环 profile）
  pm project list [--json]       列出当前 profile 已绑定的项目
  pm project use <projectId> [--json]
                                 切换当前 profile 的默认项目
  pm project add <projectId> <name> [--json]
                                 绑定（或重命名）一个项目
  pm project remove <projectId> [--json]
                                 解除一个项目绑定
  pm project init <projectId> [--name <name>] [--dir <path>] [--force] [--json]
                                 在仓库根写入 .pm/project.json 项目指针
  pm project clear [--dir <path>] [--json]
                                 清除 .pm/project.json 项目指针
  pm project resolve [--dir <path>] [--json]
                                 报告目录当前解析到的项目
  pm auth login --server <url> [--project <id>] [--agent <id>] [--label <text>] [--json]
                                 浏览器一键授权，凭据写入本机凭据文件
  pm connection add --url <url> [--label <text>]
                                 登记远程 PM 服务（仅 https:// 根路径）
  pm connection list             列出已登记的服务连接
  pm connection test [--name <id>]
                                 用真实握手验证连接与凭据
  pm connection remove --name <id>
                                 移除一个服务连接
  pm mcp-config [--json]         读取 pm-cli-path.txt，输出 mcpServers.pm-platform
  pm mcp-config --write <file> [--json]
                                 生成并合并到宿主 MCP 配置文件（保留其他内容）
  pm solo start [--dir <path>]|status|stop|open [--json]
                                 单人模式：启动、状态、停止与打开控制台
                                 （start 在目录写入或复用 .pm/project.json）
  pm mcp                         标准 MCP stdio（stdout 仅协议帧）
  pm --help                      显示本帮助

秘密只从本机凭据文件读取，不进入 argv、日志或 shell 历史。`;

export function usageText(): string {
  return `${USAGE}\n`;
}
