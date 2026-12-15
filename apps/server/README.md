# Server App

组合 Core、Storage、HTTP、MCP、嵌入式 PostgreSQL 和 AI Adapter，负责认证、任务调度与进程生命周期。不得在此复制领域规则。

- HTTP、认证和幂等契约见 [对外接口](../../docs/INTERFACES.md)。
- 身份与会话包括 owner Bearer、`cs_` 控制台会话、`uat-` 用户凭据、`agt-` 下属 agent 凭据与账号口令；租户管理员端点每次重新鉴权。
- 成员与审计由 `MembershipApplication` 与分级 `AuditApplication` 负责；所有写入重新鉴权并携带服务端 AuditContext。
- 本机组合根在单回环端口托管 Console/API/MCP，执行启动前 migration、单实例锁、Host/Origin 校验和有界关闭；另有 MCP stdio 与旧快照一次性导入入口。
- Solo 组合根使用嵌入式 PostgreSQL 和独立凭据、数据目录；团队模式使用独立 PostgreSQL。
- `/readyz` 返回 `{status, profile, schemaVersion}`，当前 schema 15。

部署与运维见 [部署运维](../../docs/OPERATIONS.md)，Agent 接入见 [集成文档](../../docs/INTEGRATION.md)。公网部署和多实例不属于当前已验证范围。
