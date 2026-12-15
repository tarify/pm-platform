# 贡献指南

感谢参与 PM Platform。外部贡献统一通过 GitHub Issue 和 Pull Request，不需要访问维护者的 PM Database。

## 开始之前

- 缺陷报告提供复现步骤、预期行为、实际行为、运行环境和脱敏日志。
- 新功能或公共契约变更先通过 Issue 讨论范围、兼容性和验收场景。
- 安全漏洞不要提交公开 Issue，请按 [SECURITY.md](SECURITY.md) 报告。
- 参与社区即表示同意遵守 [行为准则](CODE_OF_CONDUCT.md)。

## 本地开发

要求 Node `^22.13.0 || ^24.0.0 || >=26.0.0` 和 pnpm 11.28.5。

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm verify
```

单人模式运行：

```bash
node apps/cli/bin/pm.mjs solo start
```

不要提交本机凭据、`.pm-local`、数据目录、转储、日志或真实项目指针。示例统一使用占位 ID 和回环地址。

## 修改约定

- 遵循现有目录、命名、TypeScript 和测试风格。
- `packages/core` 不依赖 HTTP、MCP、数据库、宿主或具体模型厂商。
- 控制台、MCP、SDK 和第三方宿主不复制领域规则，不直接访问数据库。
- 公共包只通过根入口导出能力；新增公共能力同步类型、文档和契约测试。
- 数据库 migration 只追加，升级与回滚语义见 `docs/OPERATIONS.md`。
- 文档只描述当前有效行为，不写入进度、内部计划或历史决策归档。
- 第三方宿主适配复用 `mcp-host` 和 `plugin-settings`；插件开发见 `plugins/README.md`。

## 测试

按改动范围运行相关测试，并在提交 PR 前运行完整验证：

```bash
pnpm verify
```

涉及安装、Solo、MCP 或服务生命周期时，还应验证对应的实际主流程。自动化测试、真实宿主安装和页面验收分别说明，不相互替代。

## Pull Request

PR 应包含：

1. 变更目的和用户影响。
2. 实现范围及公共契约变化。
3. 实际运行的命令和结果。
4. 新能力的验收步骤。
5. 文档、迁移、兼容性和安全影响。

保持 PR 聚焦。审查中根据最新代码更新补丁和测试，不通过强制改写他人分支来制造线性历史。

## 许可证

贡献按仓库 [Apache-2.0](LICENSE) 许可证接收和分发。提交即表示你有权提供该贡献，并同意按同一许可证授权。
