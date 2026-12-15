# 集成测试

覆盖数据库事务与迁移注册表（含删除 Git 关联表的 migration）、多人并发、旧数据导入、Outbox 恢复、控制台会话与账号登录、单人模式（含 `.pm/project.json` 指针）与浏览器 Agent 授权全链路（Console 确认端点 + CLI 回环回调 + `uat-` 落盘 + mcp-host 写入与审计双主体）。不得依赖未说明的外部凭据；真实服务测试需明确标记。AI Provider/AiRun 尚未实现，因此暂无对应集成场景。
