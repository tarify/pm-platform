# 通用插件与宿主开发

本仓库提供通用 MCP 运行时、本机设置、服务生命周期和默认 Skill。具体宿主 manifest、安装生命周期、专属界面与真实宿主验收由对应适配器项目维护。

支持标准 MCP stdio 的宿主通常无需开发插件，直接配置 `pm mcp` 并分发 `shared/pm-workspace/SKILL.md` 即可。

## 1. 先选择接入方式

| 场景 | 推荐入口 |
|---|---|
| 标准 MCP stdio 宿主 | 直接运行 `pm mcp` |
| 需要自定义 stdio 输入输出 | `createMcpHostProxy()` |
| 已有 Node 入口，只需启动共享运行时 | `runMcpHostCli()` |
| 宿主原生注册工具、知道会话目录 | `PM_MCP_TOOLS` + `callPmTool()` |
| 设置页或连接测试 | `readSettingsView()`、`checkAgentStatus()` |
| 独立 HTTP 客户端 | `@pm-platform/sdk`，不走 MCP 适配路径 |

## 2. 可调用能力总表

### MCP 与 PM 工具

来自 `@pm-platform/mcp-host`：

| 能力 | 公共入口 |
|---|---|
| 启动标准 stdio 服务 | `runMcpHostCli()` |
| 自定义 stdio 生命周期 | `createMcpHostProxy()` |
| 进程内调用一个 PM 工具 | `callPmTool()` |
| 获取工具名称、说明、输入 Schema 与 annotations | `PM_MCP_TOOLS` |
| 真实连接诊断 | `checkAgentStatus()` |
| 底层 MCP HTTP 交换 | `postMcp()`，高级接口 |
| 读取当前连接 | `readHostSession()`、`readHostConnection()` |
| 连接与项目错误 | `McpHostError`、`PmToolCallError`、错误枚举 |

PM 业务工具包括项目、Brief、Item、Milestone、Release prepare、Decision、审计、需求条目和实体历史。完整工具表见 [`docs/INTERFACES.md`](../docs/INTERFACES.md)。

### 登录、凭据、Agent 与项目

| 能力 | 公共入口 | 包 |
|---|---|---|
| 浏览器授权登录 | `runAuthLogin()` | `@pm-platform/cli` |
| 设置页非秘密状态 | `readSettingsView()` | `@pm-platform/plugin-settings` |
| 连接列表、登记、测试、移除 | `listConnections()`、`registerConnection()`、`removeConnection()` | `@pm-platform/plugin-settings` |
| 新增、修改、删除 profile | `addProfile()`、`updateProfile()`、`removeProfile()` | `@pm-platform/plugin-settings` |
| 切换当前凭据 | `activateProfile()` | `@pm-platform/plugin-settings` |
| 同时选择模式与匹配连接 | `selectConnection()` | `@pm-platform/plugin-settings` |
| Agent 花名册增删改 | `addRosterAgent()`、`renameRosterAgent()`、`removeRosterAgent()` | `@pm-platform/plugin-settings` |
| 切换当前 Agent | `activateRosterAgent()` | `@pm-platform/plugin-settings` |
| 单次调用指定本机 Agent | `callPmTool(..., { agentId })` | `@pm-platform/mcp-host` |
| 按模式读取目录绑定 | `resolveProjectForMode()`（无绑定返回 `null`）、`resolveProjectForDirectory()`（抛错约定） | `@pm-platform/local-workspaces` |
| 写入仓库项目绑定 | 用户命令 `pm project init <projectId> --mode <solo|team>` | `@pm-platform/cli` |

### 服务与 Solo

| 能力 | 公共入口 | 包 |
|---|---|---|
| Solo 启动、状态、停止、打开 | `runSoloAction()` | `@pm-platform/cli` |
| 受管本机服务控制 | `runServiceAction()` | `@pm-platform/cli` |
| 底层服务 controller | `createLocalServiceController()` | `@pm-platform/local-service` |
| 健康与就绪探测 | `probeHealth()`、`probeReady()` | `@pm-platform/local-service` |

受管服务控制面向已安装的 Windows 本机团队服务。Solo 是独立部署 profile，启动嵌入式数据库和回环服务。

## 3. 最小 stdio 入口

```ts
import { runMcpHostCli } from "@pm-platform/mcp-host";

await runMcpHostCli(process.argv.slice(2));
```

普通宿主直接配置：

```json
{
  "mcpServers": {
    "pm-platform": {
      "command": "pm",
      "args": ["mcp"]
    }
  }
}
```

凭据来自宿主环境或本机凭据文件，不写入这段配置。交互式用户使用 `pm auth login` 完成浏览器授权。

## 4. 原生工具调用示例

```ts
import {
  PM_MCP_TOOLS,
  callPmTool,
  readHostSession,
} from "@pm-platform/mcp-host";
import { resolveProjectForMode } from "@pm-platform/local-workspaces";

export async function callFromHost(toolName, directory, args) {
  // 模式来自本机当前连接，不是调用者或模型传入的参数。
  const session = readHostSession(process.env);
  const resolved = await resolveProjectForMode(directory, session.deploymentMode);
  if (resolved === null) {
    // 正常空状态：提示用户先选择或绑定项目，不执行本次调用。
    return { status: "needs-project", message: "未选择项目，请先选择或绑定项目。" };
  }
  return callPmTool(toolName, { ...args, projectId: resolved.projectId });
}

export const toolCatalog = PM_MCP_TOOLS;
```

宿主应从 `PM_MCP_TOOLS` 生成原生工具目录。若插件根据会话目录自行确定项目，可以对模型隐藏 `projectId`，并在调用共享运行时前注入。

## 5. 设置界面示例

```ts
import {
  activateProfile,
  activateRosterAgent,
  readSettingsView,
} from "@pm-platform/plugin-settings";

const view = readSettingsView(process.env);
await activateProfile(process.env, selectedProfileId, selectedMode);
// 或一次完成“模式 + 匹配连接”的选择：
// await selectConnection(process.env, { name: selectedProfileId, deploymentMode: selectedMode });
await activateRosterAgent(process.env, selectedAgentId);
```

`readSettingsView()` 不包含凭据秘密部分。当前模式来自生效 profile 的 `deploymentMode`，选择连接与模式由同一次按锁写入生效；`selectConnection()` 校验所选连接属于请求模式，不匹配则拒绝且不改变当前连接。profile 或 Agent 切换后，共享运行时在下次调用重新读取本机状态。模式不从工具参数读取，AI 不能自行切换模式、凭据或服务。

`agt-` 自动化凭据固定 Agent，不能使用 roster 切换。用户凭据的 `agentId` 仍需通过服务端归属、冻结和项目权限校验。

## 6. 登录、Solo 与服务

用户命令与公共函数一一对应：

```text
pm auth login       → runAuthLogin()
pm solo start       → runSoloAction("start")
pm solo status      → runSoloAction("status")
pm solo stop        → runSoloAction("stop")
pm service start    → runServiceAction("start")
pm service stop     → runServiceAction("stop")
pm service restart  → runServiceAction("restart")
pm service status   → runServiceAction("status")
```

这些函数执行本机特权工作流。宿主可以把它们放在用户确认的设置或运维按钮中，不应注册成模型可任意调用的普通 PM 工具。

## 7. 凭据与项目规则

- 交互式：`PM_SERVER_URL` + `PM_USER_BEARER`，加本机 agent 声明。
- 自动化：`PM_SERVER_URL` + `PM_AGENT_BEARER`。
- 默认凭据文件：`%USERPROFILE%\.pm-platform\credentials.json`。
- 当前模式是生效 profile 的 `deploymentMode`（旧 profile 缺省时 id `solo` 为 solo，其余为 team）；环境变量凭据默认 team，可用 `PM_DEPLOYMENT_MODE` 指定。
- `.pm/project.json` 为 v2：`bindings.solo` 与 `bindings.team` 各自保存 `{ projectId, name? }`；v1 指针仍可读。
- 项目解析：显式 `projectId` → 当前 `sourceDirectory` 的最近指针中当前模式的绑定。没有绑定返回 `PROJECT_NOT_BOUND`，是正常空状态；不使用 profile 的 `activeProjectId`、不借用另一模式、不自动选第一个项目。
- 指针损坏返回 `PROJECT_POINTER_INVALID`，不猜测父目录、目录名或 Git remote。
- 每次调用重新读取凭据并重新鉴权。

完整配置和错误语义见 [`docs/INTEGRATION.md`](../docs/INTEGRATION.md)。

## 8. Skill

`shared/pm-workspace/SKILL.md` 是唯一直接维护的通用 Skill。第三方适配器可以：

1. 原样复制到宿主 Skill 目录。
2. 按宿主规范调整 frontmatter 和工具名前缀。
3. 调整宿主专属连接诊断说明。
4. 保持 PM 工作流、revision、幂等、权限和拥有者确认约束不变。

## 9. 安全与验收

适配器不得：

- 复制共享转发、项目解析或凭据存储实现。
- 直接访问 PM Database 或实现 PM 状态机。
- 自报 actor、tenant、role 或 onBehalfOf。
- 把凭据写入 manifest、argv、URL、日志、页面或模型上下文。
- 把登录、凭据切换或服务启停暴露为无需用户确认的工具。

至少验证：

1. 两种凭据轨道的握手、工具目录和工具调用。
2. 显式项目、当前模式的项目指针绑定、正常空状态与损坏指针的区分；切换模式后不会借用另一模式的绑定。
3. 凭据与 Agent 切换后的下一次调用使用新状态。
4. 无权限、冻结 Agent、非法指针和服务不可用。
5. 日志、设置页面与错误中无凭据秘密。
6. 真实宿主安装和生命周期验收；单元测试不能替代这一项。

## 10. 支持边界

平台问题应能通过公共 API、`callPmTool()` 或 `pm mcp` 复现。宿主专属 manifest、生命周期和界面问题由对应适配器项目处理。公共入口的参数、返回类型和错误类型以各包根导出的 TypeScript 声明为准。
