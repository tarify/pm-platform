# PM Platform

独立、可自托管的项目管理平台：一套领域核心、一个统一控制台，PM 数据与代码仓库分权，Agent 经 MCP 接入。

## 快速开始

要求 Node `^22.13.0 || ^24.0.0 || >=26.0.0` 与 pnpm 11.28.5。

```bash
pnpm install --frozen-lockfile
pnpm build
node apps/cli/bin/pm.mjs solo start
```

单人模式使用嵌入式 PostgreSQL，仅监听本机回环地址。首次启动只初始化本机 owner 身份与 Solo 凭据并打开 Console，不创建项目或仓库项目绑定；由用户在 Console 创建或选择项目后，用 `pm project init <projectId> --mode solo` 显式绑定到仓库。安装 `pm` 命令后，可直接使用：

```bash
pm solo start
pm solo status
pm solo open
pm solo stop
```

团队模式使用 Windows 本机生产部署和独立 EDB PostgreSQL：

```powershell
pnpm build
.\deploy\local\pm-local.ps1 install
pm auth login --server http://127.0.0.1:3000
```

`pm` 提供 `auth`、`project`、`connection`、`solo`、`service`、`mcp`，以及 `status`、`doctor` 诊断。部署细节见 [部署运维](docs/OPERATIONS.md)。

## 通用宿主与插件开发

支持标准 MCP stdio 的宿主可以直接运行 `pm mcp`，无需开发专用插件。通用工作流 Skill 位于 `plugins/shared/pm-workspace/SKILL.md`。

需要自行开发宿主适配器时，可以复用：

- `@pm-platform/mcp-host`：MCP 转发、工具目录、进程内调用、凭据读取和连接诊断。
- `@pm-platform/plugin-settings`：连接、凭据 profile、Agent 花名册、项目绑定和设置投影。
- `@pm-platform/local-service`：受管 Windows 本机服务的状态、启动、停止和重启。
- `@pm-platform/cli`：浏览器授权登录、Solo 生命周期和高级本机工作流。

从 [插件开发指南](plugins/README.md) 开始；完整行为与安全约束见 [Agent 接入与集成](docs/INTEGRATION.md)。

## 文档

| 目的 | 入口 | 读法 |
|---|---|---|
| 系统结构、边界与关键设计理由 | [architecture](docs/architecture.md) | 通读 |
| 领域与数据 | [DOMAIN](docs/DOMAIN.md) | 按任务查章节 |
| 对外接口 | [INTERFACES](docs/INTERFACES.md) | 路由、工具、SDK |
| 控制台 | [UI](docs/UI.md) | 栏目与深链 |
| Agent 接入与插件开发 | [INTEGRATION](docs/INTEGRATION.md) | 凭据、设置、服务、插件 API |
| 部署与运维 | [OPERATIONS](docs/OPERATIONS.md) | 按场景查 |
| Agent 协作约定 | [AGENTS.md](AGENTS.md) | 开工前阅读 |

文档描述当前有效契约。公开版本的用户变更通过 GitHub Releases 说明。

## 不可破坏的边界

1. `packages/core` 不依赖 HTTP、MCP、数据库、宿主或具体模型厂商。
2. 所有 PM 写入经过统一应用服务、事务、权限、revision 和审计；调用方不能自报身份。
3. 控制台、MCP、宿主插件和 AI 不直接写数据库。
4. PM Database 是协作事实的唯一来源；PM 不接入外部 Git provider。
5. `Item done`、代码合入和 `Release published` 是不同状态；发布只由拥有者确认。
6. 旧 `.ai-project` 只导入或单向导出，不与中央数据库双写。
7. 登录、凭据切换和服务启停需要用户确认，不作为模型可随意调用的普通 PM 工具。

## 仓库结构

```text
apps/
  server/         组合根：HTTP API、MCP 适配器、认证、静态托管、任务运行器
  console/        唯一全功能控制台，React 19 + hash 路由
  cli/            pm 命令与可复用的登录、Solo、服务、MCP 工作流
packages/
  core/             领域模型、命令与不变量
  storage/          事务存储、迁移、幂等、审计、Outbox
  embedded-pg/      单人模式的嵌入式 PostgreSQL 适配器
  ai/               产品 AI 扩展，当前为占位
  mcp/              MCP 协议与 PM 工具目录
  sdk/              控制台与独立客户端共享的 HTTP 客户端
  mcp-host/         宿主无关的 stdio 运行时与进程内调用
  local-config/     本机配置与凭据文件的读写
  local-workspaces/ 本机目录到项目的解析
  local-service/    受管本机服务的启停与探测
  plugin-settings/  宿主共享的设置、凭据与 Agent 操作
plugins/
  shared/           通用 pm-workspace Skill 与第三方开发指南
tests/              contract / integration / e2e
docs/               当前架构、契约与运维文档
```

## 贡献与安全

- 构建、测试和协作规则见 [AGENTS.md](AGENTS.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 漏洞报告方式见 [SECURITY.md](SECURITY.md)。
- 许可证见 [LICENSE](LICENSE)。

## 当前能力边界

- `packages/ai` 只有占位导出，产品 AI 的 Provider、AiRun 与 Proposal 未实现。
- 公网部署、多实例与 OIDC 未验证。
- 仓库提供通用宿主接入能力；具体宿主 manifest、安装生命周期和真实宿主验收由对应适配器项目维护。
