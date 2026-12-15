# MCP Adapter

提供 PM MCP 工具目录、JSON-RPC initialize/ping/tools/list/tools/call、NDJSON stdio 和 JSON HTTP 适配。

- 通过结构化 `McpApplication` 端口复用 Server `PmApplication`，不直接访问 Storage/SDK。
- actor、tenant、role、onBehalfOf 和 AuditContext 只能来自可信组合根，工具参数不可覆盖。
- 成功与错误均提供 content + structuredContent；错误复用 Server HTTP 映射。
- 审计读取使用安全 actor 投影；没有 owner-only、publish/discard、membership、policy 或 raw SQL 工具。
- 不实现 SSE、生产 OAuth Provider 或部署。

完整工具表见 [对外接口](../../docs/INTERFACES.md)；宿主接入与插件开发见 [Agent 接入与集成](../../docs/INTEGRATION.md)。
