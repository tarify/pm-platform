# 对外接口
状态：Living reference
最近核对：2026-12-14
适用范围：schema 15 及之后
权威：`apps/server/src/http.ts` 的路由表、`packages/mcp/src/tool-definitions.ts` 的工具定义、`packages/sdk` 的方法。
## 1. 通用约定
- 前缀 `/v1`；请求与响应均为 JSON。
- 认证：`Authorization: Bearer` 接 `agt-`（自动化）或 `uat-`（用户级凭据）；控制台用 `cs_` Cookie 会话。owner 令牌、Cookie 与浏览器授权令牌交换只允许回环。
- 交互式 Agent 在请求头声明 `X-PM-Agent-Id`；服务端校验归属与冻结后派生 `actor=agent`、`onBehalfOf=用户`。声明不能扩大权限。
- 写请求必须带 `Idempotency-Key`（1 到 200 字符，无首尾空白）；同一键重放返回原结果。
- 并发：读集模式带 `expectedVersions` 时按实体版本判冲突，否则按项目 `expectedRevision`。
- 列表分页：`cursor` 是不透明 keyset 令牌，响应给 `nextCursor`；为 `null` 或缺省即末页。禁止自行构造或解析游标。
- 实体列表支持可选筛选 `status`、`milestoneId`、`originBriefId` 与 `view=summary`（摘要投影，省略 statement、expectations、acceptance 等大字段）。
- 错误：稳定 `code`、可读 `message`；冲突附 `conflicts`，校验失败附字段定位。
## 2. 路由
| 资源 | 方法与路径 |
|---|---|
| 项目 | `GET /v1/projects`、`POST /v1/projects`、`GET /v1/projects/{id}`、`PATCH /v1/projects/{id}` |
| 实体 | `GET /v1/projects/{id}/entities`（带 `type` 与筛选）、`GET /v1/projects/{id}/entities/{entityType}/{entityId}` |
| 需求 | `POST /v1/projects/{id}/briefs`、`GET|PATCH /v1/projects/{id}/briefs/{briefId}`、`POST .../briefs/{briefId}/links`、`POST .../briefs/{briefId}/transitions`、`GET|POST .../briefs/{briefId}/entries` |
| 历史 | `GET /v1/projects/{id}/entities/{entityType}/{entityId}/history`（Brief / Item / Decision） |
| 工作项 | `POST /v1/projects/{id}/items`、`GET|PATCH .../items/{itemId}`、`POST .../items/{itemId}/transitions`、`POST .../items/{itemId}/block` |
| 里程碑 | `POST /v1/projects/{id}/milestones`、`GET|PATCH .../milestones/{milestoneId}`、`POST .../milestones/{milestoneId}/cancel` |
| 发布 | `GET /v1/projects/{id}/releases`、`POST .../releases/{releaseId}/publish`、`POST .../releases/{releaseId}/discard` |
| 决策 | `POST /v1/projects/{id}/decisions` |
| 能力 | `GET /v1/projects/{id}/capabilities` |
| 审计 | `GET /v1/projects/{id}/audit-events`、`GET .../audit-events/details` |
| 成员 | `POST /v1/projects/{id}/memberships`、`PATCH .../memberships/{membershipId}`、`POST .../memberships/{membershipId}/revoke` |
| 下属 agent | `POST /v1/agents`、`POST /v1/agents/{agentId}/credentials`、`POST .../credentials/{credentialId}/revoke`、`POST /v1/agents/{agentId}/freeze`、`POST /v1/agents/{agentId}/unfreeze` |
| 用户凭据 | `POST /v1/user-credentials`、`POST .../{credentialId}/rotate`、`POST .../{credentialId}/revoke` |
| 注册治理 | `GET|PUT /v1/tenant/agent-policy`、`POST /v1/agent-applications`、`POST .../{applicationId}/approve`、`POST .../{applicationId}/reject` |
| 浏览器授权 | `POST /v1/agent-authorizations`、`GET .../agent-authorizations/context`、`POST .../agent-authorizations/token`（仅回环，唯一匿名写路径） |
| 会话 | `GET /v1/console-session`、`POST /v1/console-session/logout`、`GET /v1/console-sessions`、`POST /v1/console-sessions/{sessionId}/revoke` |
| 健康 | `/healthz`、`/readyz`（含 `schemaVersion` 与 `profile`） |
非回环部署只开放 `/v1`、`/mcp` 与健康端点。
## 3. MCP 服务
入口为 `/mcp`，协议 JSON-RPC；工具名统一为 `mcp__pm-platform__pm_*`，共 23 个。
| 工具 | 作用 |
|---|---|
| `pm_bootstrap_project` / `pm_update_project` / `pm_get_project` | 项目创建、更新、读取快照与 revision |
| `pm_get_entity` / `pm_list_entities` / `pm_list_audit_events` | 单实体读取、分页列表、审计投影 |
| `pm_capture_brief` / `pm_update_brief` / `pm_link_brief` / `pm_transition_brief` | 需求全流程；`pm_link_brief` 可用 `removeDecisionIds` 移除关联 |
| `pm_append_brief_entry` / `pm_list_brief_entries` | 追加讨论条目、读取原话与讨论时间线 |
| `pm_list_entity_history` | 读 Brief / Item / Decision 的操作历史 |
| `pm_create_item` / `pm_update_item` / `pm_transition_item` / `pm_block_item` | 工作项全流程；`pm_update_item` 可改 `originBriefId` |
| `pm_create_milestone` / `pm_update_milestone` / `pm_cancel_milestone` | 里程碑 |
| `pm_prepare_release` | 准备发布切片；publish 不暴露给 MCP |
| `pm_record_decision` / `pm_supersede_decision` | 决策 |
工具参数不接收认证身份；不接收 `actor`、角色或租户覆盖。`projectId` 只用于定位，不是授权证明。
## 4. SDK 与 CLI
- `packages/sdk` 是控制台与宿主共享的 HTTP 客户端：类型、结构化错误、方法封装。方法和端点一一对应。
- `apps/cli` 提供 `pm auth`、`pm project`、`pm connection`、`pm solo`、`pm service`、`pm mcp`，另有 `pm status`、`pm doctor` 诊断。
- `pm mcp-config` 从本机安装信息生成宿主 MCP 配置片段，只写 `mcpServers.pm-platform` 一个键，不写凭据。
## 5. 幂等与恢复
- 幂等记录按 `(principal, Idempotency-Key)` 去重，重放返回首次结果与当时的 revision。
- 冲突不静默覆盖：返回冲突实体与期望、实际版本，调用方重读后重试。
- 外部副作用通过同事务 Outbox 在提交后执行；外部服务不可用不影响 PM 核心写入。
## 6. 实现边界
- 产品 AI 的 Provider、AiRun、Proposal 未实现，`packages/ai` 只有占位导出。
- 公网部署、多实例与 OIDC 未验证。