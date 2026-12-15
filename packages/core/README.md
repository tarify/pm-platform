# PM Core

宿主、传输和存储无关的实体、命令、查询、端口与业务不变量。禁止导入 HTTP、MCP、数据库、宿主或具体 AI Provider。

实现 Brief、Item、Milestone、Release、Decision 纯领域命令、Project/Principal/Membership/AuditContext 与默认拒绝授权，包含发布、丢弃、里程碑释放和实体版本冲突语义。公共根入口导出实体类型、命令和领域错误，详细契约见 [领域与数据](../../docs/DOMAIN.md)。

本包不包含数据库、认证 Provider、事务或运行时服务。
