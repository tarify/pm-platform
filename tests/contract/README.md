# Contract Tests

验证 Core 端口、HTTP/SDK、MCP、Console、Storage 和宿主适配器共享的输入、输出、错误与权限契约。构建后的公共入口、API/页面契约、响应式样式约束和统一质量门禁都在此验证；包内 workspace 依赖用于真实包名解析，共享 `tests/tsconfig.json` 用于 typecheck 与 ESLint projectService。
