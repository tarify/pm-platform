---
name: pm-workspace
description: 在当前工作区读取、创建或推进 PM Platform 的 Brief、Item、Milestone、Release 和 Decision；适用于通过 pm mcp 接入的无插件宿主，需要项目上下文、冲突处理、控制台深链或连接诊断时使用。
---

# PM 工作区

使用已连接的 `pm-platform` MCP 服务完成项目管理，工具名为 `mcp__pm-platform__pm_*`。不编辑宿主 MCP 配置，不直接读写 PM 数据库或仓库内的 PM 实体数据文件，不维护第二份可写 PM 数据。

## 建立上下文

1. 先调用 `pm_get_project` 或 `pm_list_entities` 取得当前项目上下文；`initialize` 返回的 `_meta.pm-platform` 是连接方式的唯一来源。
2. 连接由宿主通过 `pm mcp` 启动共享 stdio 运行时建立，凭据来自本机凭据文件或宿主环境：交互式会话使用 `PM_SERVER_URL` + 用户凭据 `uat-`（`PM_USER_BEARER`，旧名 `PM_USER_TOKEN`），并由本地 agent 声明文件（`PM_AGENT_CONFIG_FILE` 指向的 JSON，`{"agentId":"..."}`，热读）或 `PM_AGENT_ID` 声明 agent；无人值守自动化使用 `PM_SERVER_URL` + `PM_AGENT_BEARER`（`agt-`，旧名 `PM_AGENT_TOKEN`）。两者同时存在时用户凭据优先。凭据由 `pm auth login --server <url> [--project <projectId>]` 写入本机凭据文件（默认 `%USERPROFILE%\.pm-platform\credentials.json`，`PM_CONNECTION_FILE` 可覆盖）；team 目标经浏览器授权，Solo 目标由本机回环身份直接签发。不要读取或输出任何凭据内容。
3. **项目上下文**：共享 stdio 按「显式 `projectId` → `sourceDirectory` 的最近 `.pm/project.json` 中当前模式的绑定」解析项目，当前模式由宿主从本机凭据路由读取。需要按目录解析时，把当前工作目录作为 `sourceDirectory` 传给声明 `projectId` 的 `pm_*` 调用；宿主在该目录及各级上级查找 `.pm/project.json`（v2：`{version:2,bindings:{solo?:{projectId,name?},team?:{projectId,name?}}}`，不同模式各自绑定），目录在转发前被移除、不外传给 PM。也可以显式传 `projectId`。模式不是工具参数：不要传、不要猜，也不要自己切换模式、连接、凭据或服务；需要换项目或模式时停下请用户在 Console 或 `pm project init <projectId> --mode <solo|team>` / `pm connection use` 中操作。全局 `workspaces.json` 已弃用，不再参与解析；profile 的旧项目列表也不参与解析。当前模式无绑定返回 `PROJECT_NOT_BOUND`，这是正常的未选择项目状态：停下询问用户要选哪个项目，不按目录名或 git remote 猜测，不换用另一模式的绑定或别的项目；指针损坏返回 `PROJECT_POINTER_INVALID`；既无显式 projectId 也无 sourceDirectory 返回 `PROJECT_BINDING_REQUIRED`；存在已弃用的全局映射时返回 `WORKSPACE_FILE_DEPRECATED`。`pm_bootstrap_project` 不注入项目。
4. 首次进入项目时向用户给出一句话摘要：项目名称、当前 revision、里程碑和进行中的工作项数量。摘要只来自 PM 返回值，不来自本地文档。
5. 需要完整管理界面时打开控制台深链；宿主内没有第二份可写数据。凭据签发、轮换与撤销由用户在控制台完成。

## 连接错误

`tools/call` 的连接级失败返回 JSON-RPC 错误，`error.data.reason` 只取以下安全枚举之一，按此处理：

- `AGENT_CONNECTION_INVALID`：连接配置缺失或形态非法。请用户核对 `PM_SERVER_URL` 与凭据形态（用户凭据需 `uat-` 凭据 + 声明的 agentId，自动化需 `agt-` 凭据）；地址只含协议与主机端口。使用本地凭据文件时检查 `PM_CONNECTION_FILE`（或默认路径）是否为合法 JSON 且 `activeProfileId` 存在。
- `AGENT_CREDENTIAL_REJECTED`：凭据被服务端拒绝（已撤销、过期；用户凭据模式下还可能是声明的 agent 不存在、不属于当前用户或已冻结）。请用户在控制台「设置 → Agent 接入」轮换或重新签发凭据；不要改用其他凭据重试。
- `PM_SERVICE_UNAVAILABLE`：PM 服务不可达。请用户确认服务已启动且 `PM_SERVER_URL` 正确，然后重试。
- `PROJECT_NOT_BOUND`：当前模式在这个目录没有项目绑定。这是正常空状态，不是凭据、服务或权限错误；请用户在 Console 选择/创建项目，并由用户执行 `pm project init <projectId> --mode <solo|team>` 绑定，或用 `pm project clear --mode` 清除。不要自行写入绑定、切换到另一模式或继续调用。
- `PROJECT_POINTER_INVALID`：最近的 `.pm/project.json` 损坏或不可读；请用户修复或删除该指针后重新绑定，不要跳过它使用父目录或另一项目。
- `WORKSPACE_FILE_DEPRECATED`：本机仍有已弃用的全局仓库映射，它不再解析项目；请用户执行 `pm project init <projectId> --mode <solo|team>` 并删除旧文件。

工具业务错误（例如 `AUTHORIZATION_DENIED`）原样返回在 `result` 中，不是连接错误，不得改写为成功，也不得换用其他项目重试。

## 执行 PM 工作

- 读取项目快照（`pm_get_project`、`pm_list_entities`）后再执行写操作，使用最新 `expectedRevision`。只需掌握全局规模、状态分布或定位实体时，优先用 `pm_list_entities` 的 `view="summary"` 配合 `status` / `milestoneId` / `originBriefId` 筛选；只有需要 statement、expectations、acceptance 等大字段时才读取默认 `view="full"`。
- 列表游标 `cursor` 是不透明 keyset 令牌：禁止自行构造、解析或猜测 offset。翻页前检查返回的 `nextCursor`，为 `null` 或缺省即已到末页，不要继续翻页或换参数试探。
- 同一轮连续写操作直接复用上一条写响应的 `newRevision` 作为下一次 `expectedRevision`，无需重复调用 `pm_get_project`；跨轮恢复或发生冲突时再重新读取。
- 每次逻辑写入使用唯一且稳定的 `idempotencyKey`；只有重放同一命令时才复用该键。
- 发生 revision 冲突时重新读取实体和项目，保留用户意图，不静默覆盖他人变更。
- Item 开始前确认依赖已满足并转为 `in_progress`；只有测试或文档证据齐全后才转为 `done`。
- AI 生成内容仍是建议，不绕过普通 PM Command、权限和拥有者确认。
- 不轮换凭据、不发布 Release，除非用户明确请求对应操作。

## 实体编号约定（仅约束 AI）

- 新建 Brief、Item、Milestone、Decision、Release 时，实体 ID 分别使用 `B###`、`I###`、`M###`、`D###`、`R###` 的类型前缀加数字序号；序号至少三位，超过 `999` 后自然扩展。不得使用 `brf_*`、`itm_*`、英文 slug、标题缩写、其他语义化字符串或 UUID 作为这五类实体的 ID。
- 创建前用 `pm_list_entities`（传 `view="summary"` 减少返回体积，直至 `nextCursor` 为空）分页读取全部同类型实体，只从符合对应前缀与数字序号格式的既有 ID 中取最大数字序号并加一，不足三位时补零；不得只读取第一页，也不得根据标题、创建时间或当前会话上下文猜测下一个编号，更不要对任意猜测的高位编号逐个 `pm_get_entity` 探边。
- 写入前发现目标 ID 已存在，或写入因 ID 冲突失败时，重新读取并计算后再试；不得改用其他格式绕过冲突。
- 历史非标准 ID 保持原样，查询、依赖、归属和发布引用仍使用原 ID，不擅自迁移、重建或重编号既有实体。`idempotencyKey` 与实体内部的 acceptance/expectation 等子编号不适用本规则。

## 需求层级、发布与并发

- 归属链固定为 Milestone → Brief → Item：`Brief.milestoneId` 是需求进入发布范围的唯一归属；Item 不挂里程碑，通过创建时传入且不可变的 `originBriefId` 跟随需求。`Brief.itemIds` 只是派生投影，不要写入，也不要据它判断归属。
- 新建需求：`pm_capture_brief` 原样保存 statement → `pm_update_brief` 补 summary/expectations → `pm_transition_brief` 到 `shaped` → `pm_link_brief` 用 `milestoneId` 挂到里程碑（发布前可改挂或清空）。`adopted`、`rejected` 为终态。
- 新建 Item 时传入 `originBriefId`，挂到已评审（`shaped`/`adopted`）的需求；承担该需求的变更应复用同一需求，不另开重复工作项，也不创建无归属的新 Item。
- 准备发布时用 `pm_prepare_release` 按需求分区：`includedBriefIds` 与 `excludedBriefs` 必须恰好覆盖该里程碑快照的全部 Brief，排除必须写非空原因；被包含的 Brief 至少有一个 Item，且其全部 Item 为 `done`。不要按工作项分区，准备前对账自上一版本以来的提交与已完成工作项。
- 只有拥有者能在控制台 publish；publish 后 Milestone 变为 `released`，其 Brief 与既有 Item 一起冻结：不可更新、迁移、新增工作项、改挂或清空里程碑。后续变更必须新开 Brief / 新 Milestone。
- 历史 Item 的 `milestoneId` 不参与新发布；没有 `originBriefId` 的历史或导入工作项保留可读，但不能进入新 Release，也不要自行补建 Brief。
- 写命令可携带 `expectedVersions`（`entityType`/`entityId`/`version`）；携带后服务端按实体版本判冲突，省略时保持项目 `expectedRevision` 条件。`version` 取自 `pm_get_entity` 或 `pm_list_entities` 的返回记录。
- 冲突返回 `REVISION_CONFLICT`，`error.conflicts` 列出期望/实际版本；重新读取实体后基于最新版本重试，不静默覆盖他人变更。
- `branch` 只是工作坐标，不隔离数据、不参与冲突判定、不是服务端必填字段；发布前由拥有者在控制台确认。
- 当前会话工作目录已 Git 初始化（存在可用的 `.git`）时，新建或修改 Item 应填写 `branch` 为当前分支名：先用 `git rev-parse --abbrev-ref HEAD` 读取，再作为 `pm_create_item` / `pm_update_item` 的 `branch` 参数传入；无法读取分支名（如 detached HEAD）时留空并说明。该字段仍为可选坐标，仅用于筛选、分组和代码溯源；非 Git 项目或纯文档/调研类工作项可不填，不得为了填字段而猜测或新建分支。

## 控制台深链

需要让用户在控制台查看时，给出深链（服务地址来自 `PM_SERVER_URL`，本地部署为 `http://127.0.0.1:3000`）：

- 项目概览：`<serverUrl>/#/projects/<projectId>/overview`
- 工作项：`<serverUrl>/#/projects/<projectId>/items/<itemId>`

深链不携带任何 Token；控制台登录由用户自行完成。

## 连接诊断

宿主按 `pm mcp` 启动共享 stdio 运行时；需要检查连接时，在同一台机器的命令行执行：

```sh
pm status
pm doctor
```

两条命令都通过共享运行时完成真实 initialize 握手并输出非秘密状态：`connectionMode` 为 `user-credential` 或 `agent-credential`，用户凭据模式另含声明的 `agentId`。`pm doctor` 聚合配置与连接检查，不自动修复。安装包把 `pm.cmd` 的绝对路径写入 `%LOCALAPPDATA%\PM Platform\pm-cli-path.txt`，可用 `pm mcp-config` 据此生成宿主 MCP 配置。诊断输出不得包含原始凭据。
