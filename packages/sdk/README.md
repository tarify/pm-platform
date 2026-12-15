# PM SDK

为 Console、CLI 与独立 HTTP 客户端提供类型、结构化错误和 API 客户端。SDK 不拥有业务规则，不直接访问 Storage。

`createPmClient()` 覆盖项目、成员、Brief/Item/Milestone/Release/Decision、审计、发布、能力查询、控制台会话、账号登录、Agent 与租户后台。常规 MCP 宿主适配使用 `@pm-platform/mcp-host`，不通过 SDK 复制 PM 业务工作流。

路由、参数和错误契约见 [HTTP API 与 SDK 参考](../../docs/INTERFACES.md)。公共根导出以 `src/index.ts` 和生成的 `.d.ts` 为准。
