# PM Platform 架构

状态：Living architecture
最近核对：2026-12-14
适用范围：代码基线 schema 15（`packages/storage/src/schema.ts` 的 `SCHEMA_VERSION`）及之后

本文说明系统结构：为什么这样分层、边界在哪、一次写入如何取得一致。字段级契约见契约文档，部署步骤见运维文档，版本历史见发布说明。

## 1. 定位与非目标

**目标**

- 为个人和团队提供统一、可自托管的 PM 服务。
- 一套领域核心、一套全功能控制台，多种宿主与 Agent 接入。
- 多用户身份、权限、并发和用户粒度审计是一等能力。
- PM 只维护协作事实，不保存、不镜像、不追踪仓库内的代码事实。
- 产品 AI 可插拔，并复用普通 PM 权限与命令体系。

**非目标**

- 不接入 GitHub、GitLab 或任何外部 Git provider，也不自建 Git 托管、PR 评审或模型训练平台。
- 不维护两套全功能 UI。
- 不支持中央数据库与仓库内 JSON 的双写同步。
- 不让 AI、MCP 或宿主插件绕过业务与权限层。

## 2. 总体结构

```mermaid
flowchart LR
  subgraph Clients[客户端与宿主]
    Console[统一控制台 React 19]
    GenericHost[通用 MCP 宿主]
    ThirdParty[第三方宿主适配器]
    RawAgent[其他 MCP 客户端]
    CLI[CLI 与脚本]
  end

  subgraph Edge[接入层 apps/server]
    HTTP[HTTP API /v1]
    MCPAD[MCP 适配器]
    Static[同源静态 Console]
  end

  subgraph HostRuntime[共享宿主运行时 packages/mcp-host]
    Host[stdio 会话<br/>凭据加载<br/>项目解析<br/>HTTP 转发]
  end

  subgraph Platform[模块化单体]
    App[PmApplication]
    Core[PM Core]
    Store[Storage 事务]
    AI[AI 扩展 未实现]
    DB[(PM Database)]
  end

  Model[模型服务]

  Console --> HTTP
  GenericHost --> Host
  ThirdParty --> Host
  RawAgent --> Host
  CLI --> HTTP
  Host -->|"HTTP /mcp"| MCPAD
  HTTP --> App
  MCPAD --> App
  Static --> Console
  App --> Core
  App --> Store
  Store --> DB
  App --> AI
  AI --> Model
```

部署形态是**模块化单体 + 单 PostgreSQL 数据库 + 异步工作进程**。团队模式为单机、仅回环、单实例锁；不提前拆微服务。两种部署 profile 见 §8。

## 3. 事实来源

| 数据 | 权威来源 |
|---|---|
| Principal、Membership、Brief、Item、Milestone、Release、Decision、PM 审计 | PM Database |
| 需求条目（原话/讨论）、实体历史、成员自动授权 provenance | PM Database（只追加） |
| 模型响应与用量 | 未来由 PM AiRun 记录；Provider 只是外部服务 |

核心关联：

```text
user Principal 1 - n agent Principal（ownerPrincipalId，创建后不可转移，可被冻结）
user Principal 1 - n UserCredential（uat-，按设备 label，只存 SHA-256）
agent Principal 1 - 0..1 active AgentCredential（轮换即撤销旧凭据）
agent Principal n - n Project（membership role=agent）
tenant 1 - 1 AgentRegistrationPolicy（auto / review）
tenant 1 - n AgentApplication（pending / approved / rejected）
```


## 4. 包边界

依赖方向见下面两张图：客户端与接入链路、服务端组合链路。

**客户端与接入链路**

```mermaid
flowchart TD
  subgraph Surface[界面与宿主]
    Console[apps/console]
    CLI[apps/cli]
    SharedSkill[plugins/shared]
    ThirdPartyAdapter[第三方宿主适配器]
  end

  subgraph Access[接入与共享运行时]
    Sdk[packages/sdk]
    Host[packages/mcp-host]
    Mcp[packages/mcp]
    Settings[packages/plugin-settings]
    LocalStack[local-config<br/>local-workspaces<br/>local-service]
  end

  Core[packages/core]
  Console --> Sdk
  CLI --> Sdk
  CLI --> Host
  CLI --> Settings
  CLI --> LocalStack
  ThirdPartyAdapter --> Host
  ThirdPartyAdapter --> Settings
  SharedSkill -.工作流说明.-> ThirdPartyAdapter
  Settings --> Host
  Settings --> LocalStack
  Host --> Mcp
  Host --> LocalStack
  Sdk --> Core
  Mcp --> Core
```

**服务端组合链路**

```mermaid
flowchart TD
  Server[apps/server 组合根]
  McpS[packages/mcp]
  subgraph Infra[基础设施适配]
    Store[packages/storage]
    Embed[packages/embedded-pg]
    Ai[packages/ai 占位]
  end
  CoreS[packages/core]
  DB[(PostgreSQL)]

  Server --> McpS
  Server --> Store
  Server --> Embed
  Server --> Ai
  Store --> CoreS
  Store --> DB
  Embed --> Store
  Ai --> CoreS
  McpS --> CoreS
```

依赖方向只能向下：宿主与传输指向应用核心，Core 不得反向依赖任何 Adapter。`pnpm check:boundaries` 按允许矩阵逐包校验 import 与 manifest 边，越界即失败。

| 模块 | 职责 | 禁止 |
|---|---|---|
| `packages/core` | 实体、命令、查询端口、不变量、角色矩阵 | 导入 Web、DB、MCP、宿主、SDK 或具体 AI Provider；执行 I/O |
| `packages/storage` | Core 端口的 PostgreSQL 实现：事务、条件 revision、幂等、审计、Outbox、迁移、身份与会话存储 | 复制领域规则；向传输层暴露 rawQuery |
| `packages/embedded-pg` | 单人模式的嵌入式 PostgreSQL：实现 Storage 的 SqlRunner 端口、数据目录独占与快照备份 | 复制领域规则；让 storage 反向依赖 PGlite |
| `apps/server` | 组合 Core、Storage 与 Adapter；HTTP、MCP、认证、静态托管、任务调度、本机生产生命周期 | 复制领域规则 |
| `packages/mcp` | MCP 协议、工具注册表与执行器 | 直接访问 Core、Storage 或 SDK；开放 raw SQL |
| `packages/mcp-host` | 宿主无关的 stdio 会话、双轨凭据加载、projectId 校验、HTTP 转发、安全错误 | 实现 PM 业务规则；导入 Core、Storage、Server 或 SDK |
| `packages/sdk` | 类型、结构化错误、HTTP 客户端 | 拥有业务规则 |
| `packages/local-config` | 本机配置与凭据文件的读写、CAS 与原子写 | 缓存认证结果；写入仓库内文件 |
| `packages/local-workspaces` | 本机目录到项目的指针解析 | 决定授权；访问服务端数据库 |
| `packages/local-service` | 本机服务的启停与健康探测 | 承载业务逻辑 |
| `packages/plugin-settings` | 宿主共享的设置页与凭据表单 | 直接读写凭据明文并回显 |
| `apps/console` | 唯一全功能 UI：React 19 视图层、controller、hash 路由 | 直接访问数据库或复制状态机 |
| `apps/cli` | 本机特权命令：授权登录、项目指针、连接与服务管理、solo 生命周期、MCP 启动 | 复制领域规则；把凭据写入 argv、URL 或日志 |
| `packages/ai` | Provider、AiRun、ContextBuilder、Proposal（未实现） | 事务内调用模型；绕过权限 |
| `plugins/shared` | 宿主无关的默认 `pm-workspace` Skill | 包含宿主专属 manifest、生命周期或连接实现 |
| 第三方宿主适配器 | 宿主清单、入口声明、Skill、打包与真实宿主验收 | 复制共享运行时；实现权限或状态规则 |

## 5. 写入与并发

项目 revision 是提交排队号与审计时钟；冲突判定由命令读集中的实体版本决定。

```mermaid
sequenceDiagram
  participant C as 客户端或 Agent
  participant E as 接入层
  participant A as PmApplication
  participant S as Storage
  participant DB as PostgreSQL

  C->>E: 请求 Bearer 或 Cookie
  E->>E: 认证并生成 Principal 与 AuditContext
  E->>A: 命令 可选 expectedVersions 与 Idempotency-Key
  A->>S: 预读与命令重放
  A->>A: 装载命令读集
  A->>S: write 当前身份重新鉴权
  S->>DB: 事务 锁项目行 校验实体版本 不变量 审计 幂等 Outbox
  DB-->>S: 提交或回滚
  S-->>A: WriteResult newRevision
  A-->>C: 结果 冲突不静默覆盖
```

1. 接入层完成认证，生成服务端 Principal 与 AuditContext；调用方不能自报身份。
2. 应用层重新鉴权，校验项目成员与动作权限。
3. 校验输入与幂等键：未带 `expectedVersions` 时沿用项目 `expectedRevision`，带上时按实体版本判冲突。
4. 在一个事务内锁项目行、校验读集版本、执行不变量、写审计与条件更新；实体行 insert 置 1，replace 或 touch 递增 `entities.version`。
5. 需求内创建以 `Brief.version` 为锚：目标 Brief 必须 shaped 或 adopted，创建成功使其版本前进，同需求并发创建只有一个成功。
6. 发布 `prepare` 按读取时画面生成草稿；`publish` 盖章时重扫里程碑条目并入读集，扫描后有人改动即失败重来。
7. 需要外部副作用时在同一事务写 Outbox，提交后异步执行；外部调用不在数据库事务内等待。
8. 返回新 revision 与变更实体；冲突返回具体实体与期望、实际版本，不静默覆盖。
9. 时间线与历史在同一事务内追加：`entity_history` 记状态、字段、关联与条目变更，`brief_entries` 记原话与讨论；作者由 Storage 从 AuditContext 填充，时间取命令 `occurredAt`，调用方不提供 actor。`Brief.itemIds` 投影由 Storage 按 Item 的 `originBriefId` 重算，不为 `item.write` 打开写 Brief 的通道。

UI 冲突时保留草稿并重新读取；Agent 重试复用幂等键。AuditContext 至少含 `actorId`、`actorKind`、`authSubject`、`onBehalfOf`、`clientId`、`requestId`、`correlationId`；凭据与令牌不进入审计。

## 6. 身份、权限与接入层

- 身份模型：`tenant -> principal -> credential / membership / console session`，所有登录方式最终解析到同一个 Principal。
- 口令只存 scrypt 派生值；会话、配对码、邀请码与 agent 凭据只存摘要，明文只在创建响应出现一次。
- owner 仅限 human user；service 最高 maintainer；agent 使用非 owner 矩阵，代表用户时取两者项目角色的交集。
- 每次读写都重新加载 Principal 与 Membership 并重新授权；隐藏按钮只是 UX。
- 登录方式：账号口令、邀请或重置码、本机配对码、访问令牌、`agt-` 自动化凭据、`uat-` 用户级凭据加 `X-PM-Agent-Id` 声明。
- 默认只监听 `127.0.0.1`；显式配置非回环 `PM_HOST` 时要求 TLS。远程只开放 `/v1`、`/mcp` 与健康端点，`agt-` 与 `uat-` 是远程 Bearer；owner 令牌、`cs_` Cookie 与浏览器授权令牌交换限回环。
- 远程人类 Console 必须显式登记精确 HTTPS origin，服务端校验 Host 与 Origin，并保持 Secure、HttpOnly、SameSite Cookie 与 CSRF 防护。
- agent 权限是治理护栏而非隔离边界：单份用户凭据泄漏的爆炸半径是该用户全部未冻结 agent。
- 用户获得项目成员时，其名下最早创建且未冻结的 agent 自动加入同一项目（服务端以数据判定，不接受客户端自报）；provenance 记于 `membership_auto_grants`，撤销该用户时级联撤销其自动成员，撤销后不自动复活。

## 7. 控制台与宿主

- 控制台是唯一全功能 UI：10 个项目栏目，加 `#/admin/*` 租户管理中心与 `#/agent-authorize` 授权确认页。
- 项目栏目：overview、briefs、items、milestones、releases、activity、decisions、members、audit、agents。
- 视图层为 React 19；controller、hash 路由与 SDK 契约保持独立。URL 只带稳定实体 ID，不带令牌、actor 或角色。
- 账号登录后 `GET /v1/console-session` 静默恢复；管理中心入口隐藏不是授权。
- 通用宿主通过 `pm mcp` 或 `packages/mcp-host` 接入；第三方适配器只声明宿主入口并复用共享运行时。`packages/mcp-host` 负责读取本地凭据文件（默认 `%USERPROFILE%\.pm-platform\credentials.json`，多 profile 与 `activeProfileId`）或环境变量，校验 projectId 并转发 `tools/call`。当前生效 profile 的 `deploymentMode` 定义本机当前模式；每次调用重新读取凭据与本地配置，不缓存认证结果。
- 目录到项目的解析只认 `.pm/project.json`：显式 projectId 优先，否则按当前模式读取目录自身及向上遇到的最近指针中的 `bindings.<mode>`。没有该模式绑定是正常的“未选择项目”空状态，不继续向上、不回退 profile 的 `activeProjectId`、不借用另一模式；指针损坏立即失败。仓库指针对模式与当前连接不承担存储。模式不是 AI 工具参数，切换模式、凭据或服务由用户操作，服务端仍对每次调用重新鉴权。登录、凭据与 Agent 切换、本机服务控制的公共入口见 [Agent 接入与集成](INTEGRATION.md)。

## 8. 部署 profile

```mermaid
flowchart TB
  subgraph Team[团队模式 本机生产]
    T1[pm-local.ps1 注册计划任务] --> T2[apps/server 仅 127.0.0.1]
    T2 --> T3[(EDB PostgreSQL)]
    T4[标准浏览器 Console] --> T2
    T5[pm auth login] --> T2
  end

  subgraph Solo[单人模式]
    S1[pm solo start] --> S2[apps/server 仅回环]
    S2 --> S3[(嵌入式 PostgreSQL 数据目录)]
    S4[标准浏览器 Console] --> S2
  end
```

| | 团队模式 | 单人模式 |
|---|---|---|
| 存储 | 独立 EDB PostgreSQL | `packages/embedded-pg` 嵌入式 PostgreSQL，数据目录独占 |
| 身份 | 账号口令、邀请、配对码、`uat-` 与 `agt-` 凭据 | 服务端派生的单一 owner，回环免登录；首次启动只初始化 owner |
| 启动 | `pm-local.ps1 install` 注册计划任务 | `pm solo start` 一条命令 |
| 隔离 | 独立数据目录、凭据文件与端口 | 独立数据目录、凭据文件与端口 |

两种 profile 复用同一套领域模型、同一份迁移清单与同一个 Console，可同机共存。

Solo 的 owner 可以创建、列出和切换多个项目；“单默认项目”不是领域模型。首次启动不创建项目、不预写绑定、不自动选择已有项目，既有项目保留。模式（solo/team）及连接是对应的本机路由：一次用户操作同时选择模式与匹配的连接，模式随后由宿主透明用于解析；AI 继续调用同一套业务工具，不传模式参数。

## 9. 架构验收清单

- 任一 Adapter 删除后，Core 与业务规则仍可独立测试。
- 同一 Project 在任意分支与 worktree 中显示一致。
- 未授权用户不能通过 API、MCP、AI 或猜测 project id 跨边界访问。
- 同版本并发写只有一个成功；重试不产生重复实体或事件。
- Outbox 事件随业务写入在同一事务落库，外部副作用在事务外通过重试和幂等状态转换执行。
- 外部服务不可用时 PM 核心功能不受影响。
- 宿主路由失败不发起下游调用；projectId 从不被当作授权证明。

## 10. 关键设计理由

- **模块化单体**：在保持 Core、Storage、传输和宿主边界的前提下减少部署与分布式一致性成本；单机单实例是当前明确的部署范围。
- **统一事务写入**：权限、条件 revision、幂等、审计和 Outbox 必须在同一写入链路中完成，避免不同客户端形成绕过路径。
- **单一控制台**：所有完整管理能力共享一套视图和 SDK 契约，宿主只承担接入与轻量设置，不复制业务界面。
- **共享宿主运行时**：凭据、项目解析、协议转发和安全错误由 `mcp-host` 统一实现，使第三方适配器保持薄层并复用相同安全语义。
- **两种部署 profile**：团队模式使用独立 PostgreSQL，单人模式使用嵌入式 PostgreSQL；二者复用同一领域模型、迁移清单和 Console。
- **拥有者确认发布**：代码合入、工作项完成和产品发布分别表示不同事实，最终发布始终由拥有者确认。
- **公开当前契约**：文档描述当前有效行为和设计理由；版本变更通过公开 Release 说明，历史实施过程不属于运行契约。
