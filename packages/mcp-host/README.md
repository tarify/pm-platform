# MCP Host

宿主无关的共享 Agent 接入运行时：MCP NDJSON stdio、凭据加载、目录到项目解析、进程内 PM 工具调用、HTTP `/mcp` 转发、安全错误映射和连接诊断。

完整接入指南见 [`plugins/README.md`](../../plugins/README.md) 与 [Agent 接入与集成](../../docs/INTEGRATION.md)。

## 主要入口

| 入口 | 作用 |
|---|---|
| `runMcpHostCli(args?)` | 启动共享 stdio CLI；支持默认 MCP 服务与状态/项目命令 |
| `createMcpHostProxy(options?)` | 创建可控输入输出的 stdio proxy，返回 `start()` 与 `close()` |
| `callPmTool(toolName, args, options?)` | 使用当前本机凭据调用一个 PM MCP 工具 |
| `checkAgentStatus(options?)` | 执行真实 initialize 握手并返回非秘密状态 |
| `PM_MCP_TOOLS` | PM 工具名称、说明、输入 Schema 与 annotations 的唯一目录 |
| `postMcp(...)` | 原始 MCP HTTP 交换，高级底层入口 |

### stdio

```ts
import { runMcpHostCli } from "@pm-platform/mcp-host";

await runMcpHostCli(process.argv.slice(2));
```

### 进程内工具调用

```ts
import { callPmTool } from "@pm-platform/mcp-host";

const result = await callPmTool("pm_get_project", { projectId });
```

用户凭据模式可通过 `options.agentId` 为单次调用声明本机 agent。共享运行时逐次读取凭据，服务端逐次校验归属、冻结状态和项目权限。`agt-` 凭据固定 agent，覆盖项不改变这一边界。

### 工具目录

```ts
import { PM_MCP_TOOLS } from "@pm-platform/mcp-host";
```

宿主应复用该目录注册工具和生成 `tools/list`，不要复制工具 JSON Schema。业务工具说明见 [对外接口](../../docs/INTERFACES.md)。

## 高级本机入口

包根还导出：

- `readHostConnection()`、`readHostSession()`：读取当前环境或本机文件中的连接；会话包含当前 `deploymentMode`，`project` 恒为 null，项目上下文按调用解析。
- `readCredentialFile()`、`writeCredentialFileAtomic()`、`serializeCredentialStore()`：凭据文件底层操作。
- `activeProfile()`、`activeProject()`：读取活动 profile 与项目。
- `parseCredential()`、`parseServerUrlValue()`：格式校验。
- `McpHostError`、`PmToolCallError`：连接错误与 PM 业务错误。
- `HOST_ERROR_REASONS`、`PROJECT_BINDING_ERROR_REASONS`：安全错误枚举。

常规设置界面优先使用 `@pm-platform/plugin-settings`，不要自行组合底层凭据写操作。凭据写入必须具备共享锁、原子写和非秘密投影。

## 凭据与项目

- 交互式：`PM_SERVER_URL` + `PM_USER_BEARER` + 本机 agentId。
- 自动化：`PM_SERVER_URL` + `PM_AGENT_BEARER`。
- 旧名 `PM_USER_TOKEN`、`PM_AGENT_TOKEN` 兼容。
- 默认凭据文件：`%USERPROFILE%\.pm-platform\credentials.json`；`PM_CONNECTION_FILE` 可覆盖。
- 当前模式来自生效 profile 的 `deploymentMode`（旧文件按 id `solo` 区分，其余 team）；环境变量凭据默认 team，可由 `PM_DEPLOYMENT_MODE` 指定。切换模式与匹配连接使用 `selectConnection()`，不是工具参数。
- 项目顺序：显式 `projectId` → 当前模式读取 `sourceDirectory` 及其父目录最近指针对应 `bindings.<mode>`。没有该模式绑定返回 `PROJECT_NOT_BOUND`（正常空状态）；不使用 profile 的 `activeProjectId`，不借用另一种模式。
- `.pm/project.json` v2 按 `bindings.solo` / `bindings.team` 保存；v1 兼容读取，显式写入升级为 v2。指针损坏返回 `PROJECT_POINTER_INVALID`。
- 凭据文件非法、指针损坏或凭据被拒绝时失败关闭。

`initialize` 报告连接模式、部署模式和非秘密能力信息，不返回项目、actor 或凭据。`tools/call` 重新读取本机配置并由服务端重新鉴权。

## 错误

- `McpHostError`：本机配置、项目解析、连接和安全协议错误。
- `PmToolCallError`：服务端返回的结构化 PM 业务错误，含 `code` 与安全 `data`。

连接原因只使用 `AGENT_CONNECTION_INVALID`、`AGENT_CREDENTIAL_REJECTED`、`PM_SERVICE_UNAVAILABLE`。错误不输出原始凭据或上游秘密响应。

## 边界

本包只依赖协议、工具定义和本机配置能力，不导入 Core、Storage、SDK 或 Server，不实现 PM 领域规则。公开根导出以 `src/index.ts` 和生成的 `.d.ts` 为准。
