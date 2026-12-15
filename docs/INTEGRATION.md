# Agent 接入与集成

状态：Living reference
适用范围：当前 `packages/mcp-host`、`packages/plugin-settings`、`packages/local-service` 与 `apps/cli` 公共入口。
权威：对应包的 `src/index.ts`、工具目录和实现；本文说明如何组合这些能力。

## 1. 接入方式

标准 MCP 宿主优先使用产品 CLI：

```text
宿主 MCP 配置 → pm mcp → packages/mcp-host → HTTP /mcp → PM Application
```

需要宿主原生工具、设置界面或自定义生命周期时，使用共享包开发薄适配器：

```text
第三方宿主适配器
  → packages/mcp-host        工具目录、调用、凭据与诊断
  → packages/plugin-settings 凭据 profile、Agent 与项目设置
  → packages/local-service   受管本机服务控制
  → apps/cli                 浏览器登录与 Solo 工作流
```

适配器不得复制 PM 领域规则、转发逻辑或凭据存储实现。公共 API 总表和示例见 [`plugins/README.md`](../plugins/README.md)。

## 2. 凭据轨道

| 轨道 | 配置 | 适用 | 认证主体 |
|---|---|---|---|
| 交互式 | `PM_SERVER_URL` + `PM_USER_BEARER`，加本机 agent 声明 | 人在场的 Agent 会话 | 用户；执行主体为声明的 agent |
| 自动化 | `PM_SERVER_URL` + `PM_AGENT_BEARER` | 无人值守流水线 | agent 本身 |

旧名 `PM_USER_TOKEN`、`PM_AGENT_TOKEN` 仍兼容。连接也可以全部来自本机凭据文件；文件存在且合法时优先于环境变量，文件非法时失败关闭。

默认凭据文件为 `%USERPROFILE%\.pm-platform\credentials.json`，可用 `PM_CONNECTION_FILE` 覆盖。文件保存多 profile 和 `activeProfileId`。共享运行时每次调用重新读取配置，因此切换 profile、轮换凭据或切换 agent 后无需重启宿主。

用户凭据模式通过 `PM_AGENT_CONFIG_FILE` 指向的 JSON 或 `PM_AGENT_ID` 声明 agent，转发时携带 `X-PM-Agent-Id`。服务端逐请求校验 agent 归属、冻结状态和项目成员关系；声明不能扩大权限。

## 3. 浏览器授权登录

用户命令：

```bash
pm auth login --server <url> [--project <projectId>] [--agent <agentId>] [--label <text>]
```

进程内入口为 `@pm-platform/cli` 的 `runAuthLogin()`。流程固定为：

1. 生成 OAuth 授权码 + PKCE S256 与 `state`。
2. 仅在 `127.0.0.1` 随机端口启动一次性回调监听。
3. 打开 Console `#/agent-authorize`，由用户确认。
4. 用一次性授权码交换设备级 `uat-` 凭据。
5. 通过共享设置层原子写入本机凭据文件。

`PM_NO_BROWSER=1` 时输出授权 URL，供无桌面环境人工打开。凭据不进入浏览器页面、argv、URL、日志或函数成功结果。登录需要人的授权确认，不应注册为模型可自动执行的普通 PM 工具。

## 4. 凭据、Agent 与项目切换

### 4.1 设置状态

`@pm-platform/plugin-settings` 的 `readSettingsView(env)` 返回设置界面需要的非秘密投影：profile 列表、当前 profile、凭据模式、server URL、Agent 花名册和当前 agentId。不会返回凭据秘密部分。

### 4.2 切换凭据 profile

```ts
import { activateProfile } from "@pm-platform/plugin-settings";

await activateProfile(process.env, profileId);
```

相关能力：

- `listConnections()`：列出连接。
- `registerConnection()`、`removeConnection()`：登记或移除服务连接。
- `addProfile()`、`updateProfile()`、`removeProfile()`：管理 profile。
- `activateProfile()`：切换 `activeProfileId`。

当前 `pm connection` 提供 `add/list/test/remove`；profile 切换的公共函数由设置包提供。后续调用会热读新 profile。

### 4.3 切换 Agent

用户凭据模式下，设置界面使用：

```ts
import { activateRosterAgent } from "@pm-platform/plugin-settings";

await activateRosterAgent(process.env, agentId);
```

`addRosterAgent()`、`renameRosterAgent()`、`removeRosterAgent()` 管理本机花名册。切换只修改本机声明，服务端仍在每次调用时重新授权。

原生宿主也可以按项目为单次调用传入：

```ts
await callPmTool("pm_get_project", { projectId }, { agentId });
```

该值只能来自本机设置，不能接受模型自报。`agt-` 凭据已经固定 agent，不能通过 roster 或覆盖项切换。

### 4.4 切换项目

- `pm project init <projectId>`：写当前仓库 `.pm/project.json`。
- `pm project list/use/add/remove`：管理当前 profile 的项目绑定。
- 设置包对应提供 `addProjectBinding()`、`useProjectBinding()`、`removeProjectBinding()`。

## 5. 目录到项目

解析顺序固定为：

1. 显式 `projectId`。
2. `sourceDirectory` 自身及向上逐级的 `.pm/project.json`。
3. 当前 profile 的 `activeProjectId`。

指针格式：

```json
{ "version": 1, "projectId": "prj_…", "name": "可选显示名" }
```

`.pm/project.json` 可提交到目标仓库，用于跨机器共享项目指针。它绝不包含 agentId 或凭据。

解析失败立即报错，不按目录名或 Git remote 猜测项目：

- 无可用指针：`PROJECT_NOT_RESOLVED`。
- 指针损坏：`PROJECT_POINTER_INVALID`。
- 三种来源都缺失：`PROJECT_BINDING_REQUIRED`。
- 存在旧全局映射：`WORKSPACE_FILE_DEPRECATED`，旧映射不参与解析。

stdio 宿主从工具参数取得 `sourceDirectory`，目录只用于本机解析，转发前移除。原生宿主可使用 `@pm-platform/local-workspaces` 的 `resolveProjectForDirectory()`。

## 6. 服务与 Solo 生命周期

这些能力面向用户确认的设置或运维界面。

| 能力 | 用户命令 | 进程内入口 | 范围 |
|---|---|---|---|
| Solo 启动 | `pm solo start [--dir <path>]` | `@pm-platform/cli` 的 `runSoloAction("start")` | 嵌入式数据库、服务、凭据、项目指针和 Console |
| Solo 状态/停止/打开 | `pm solo status/stop/open` | `runSoloAction()` | Solo 独立状态目录 |
| 受管服务启动 | `pm service start` | `runServiceAction("start")` 或 `createLocalServiceController().start()` | 已安装的 Windows 本机团队服务 |
| 受管服务停止/重启/状态 | `pm service stop/restart/status` | 对应 action 或 controller 方法 | 固定部署入口与有界健康检查 |
| 连接诊断 | `pm status`、`pm doctor` | `checkAgentStatus()` | 真实 initialize 握手与非秘密状态 |

`local-service` 只控制固定 Windows 计划任务和部署脚本，不接受任意可执行文件、shell 片段、SQL 或身份参数。活动 profile 指向远程服务时，CLI 拒绝执行本机控制。

Solo 与团队模式拥有独立数据目录、凭据文件和端口，可同机共存。Solo 默认使用嵌入式 PostgreSQL 和回环免登录 Console；`/mcp` 仍需要真实凭据。

## 7. 开发宿主适配器

### 7.1 直接启动 stdio 运行时

```ts
import { runMcpHostCli } from "@pm-platform/mcp-host";

await runMcpHostCli(process.argv.slice(2));
```

需要控制输入输出时使用 `createMcpHostProxy()`，启动返回的 proxy 并在宿主退出时关闭。普通 MCP 宿主无需编写代码，直接配置 `pm mcp`。

### 7.2 原生进程内工具

```ts
import {
  PM_MCP_TOOLS,
  callPmTool,
} from "@pm-platform/mcp-host";
import { resolveProjectForDirectory } from "@pm-platform/local-workspaces";

const projectId = await resolveProjectForDirectory(sessionDirectory);
const result = await callPmTool("pm_get_project", { projectId });
```

`PM_MCP_TOOLS` 是工具名称、说明、输入 Schema 和 annotations 的唯一目录。宿主注册原生工具时复用该目录，不手工复制 Schema。插件按会话目录解析项目时，可以从面向模型的参数 Schema 中去掉 `projectId`，但转发前必须注入解析结果。

### 7.3 连接状态

`checkAgentStatus()` 执行真实下游 `initialize`，返回连接模式、server URL、非秘密凭据 ID、用户模式 agentId 和项目绑定摘要。不会返回原始凭据。

### 7.4 Skill

`plugins/shared/pm-workspace/SKILL.md` 是默认通用产品。第三方适配器可以原样分发，也可以按宿主规范调整 frontmatter、工具名前缀和连接诊断段落。PM 工作流、并发和权限约束应保持不变。

## 8. 错误与安全边界

连接级错误只暴露安全枚举：

| 原因 | 含义 |
|---|---|
| `AGENT_CONNECTION_INVALID` | 地址、凭据或 agent 声明配置非法 |
| `AGENT_CREDENTIAL_REJECTED` | 凭据或声明的 agent 被服务端拒绝 |
| `PM_SERVICE_UNAVAILABLE` | 服务不可达或响应不可用 |

项目解析错误使用 §5 的稳定原因。`McpHostError` 表示本机或连接错误，`PmToolCallError` 保留服务端返回的安全业务错误。

- 凭据只能来自宿主环境或本机凭据文件，不写入 manifest、MCP 参数、日志、握手扩展字段或错误详情。
- 不把凭据明文返回给页面或模型；设置界面只使用非秘密投影。
- 调用方不能指定 actor、tenant、role 或 onBehalfOf；身份由服务端从凭据派生。
- `projectId` 是路由与授权对象，不是身份证明。
- 登录、切换凭据、切换 agent 和进程启停由用户确认，不开放为模型任意调用的普通 PM 工具。
- 真实宿主安装、页面验收与自动化单元/契约测试分别记录。

## 9. HTTP SDK 与旧数据

独立 HTTP 客户端可使用 `@pm-platform/sdk` 的 `createPmClient()`；常规 MCP 适配器使用 `mcp-host`，不通过 SDK 绕过 MCP 或实现业务规则。路由与方法见 [对外接口](INTERFACES.md)。

旧 `.ai-project` 快照只能显式导入，保留可映射实体、事件与时间；导出是单向快照，不回写旧仓库文件，也不与 PM Database 双写。
