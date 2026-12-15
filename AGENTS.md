# AGENTS.md — PM Platform 协作约定

## 上下文

- 按任务读取相关代码和当前契约文档；`README.md` 与 `docs/architecture.md` 是架构入口。
- 领域、接口、Console、接入和部署分别查阅 `docs/DOMAIN.md`、`INTERFACES.md`、`UI.md`、`INTEGRATION.md`、`OPERATIONS.md`。
- 文档描述当前行为；代码、类型定义和实际测试是实现的直接依据。

## 推进与验证

- 优先完成一个完整流程或增量，再运行相关单元、契约、集成或 E2E 测试；高风险改动做必要的中间验证。
- 并行工作时避免同一文件多个写入者和未报告的后台任务。
- 完成后审查最终 diff，重点检查权限绕过、跨租户访问、重复写入、并发冲突和敏感信息。
- 记录实际测试命令和结果；源码完成、部署、插件安装和页面验证分别报告。
- 标准验证为 `pnpm verify`。涉及安装产物时，还要在干净环境验证安装和启动，而不只检查 import 或编译。

## 文档

- 仓库文档只保留当前契约、关键设计理由和操作步骤。进度、计划和内部验收记录不进入公开文档。
- `docs/` 阅读面固定为 architecture、DOMAIN、INTERFACES、UI、INTEGRATION、OPERATIONS；新增文档先修改 `scripts/quality/check-docs.mts` 白名单。
- 契约或架构变化同步对应文档；历史决策编号和已移除实现不作为当前依据。
- 插件开发入口是 `plugins/README.md`，包级公共入口以各包 `src/index.ts` 与生成的 `.d.ts` 为准。

## 架构硬约束

- PM Database 是协作事实的唯一来源；不接入外部 Git provider，也不允许双写或让目标仓库内的 `.ai-project` 与中央数据库竞争。
- `packages/core` 保持宿主和传输无关。任何 Adapter 不得复制领域规则。
- 认证身份只能由服务端从凭据派生；调用方不得自报认证身份。调用方可声明其名下未冻结的 agent 作为审计主体与权限上限之一；服务端必须校验归属与状态，声明不得扩大权限。
- 所有写操作必须重新鉴权，并携带服务端生成的 Actor/AuditContext。
- 外部模型调用不得在数据库事务内等待；使用 Outbox、幂等、重试、取消和对账。
- AI 输出默认是 Proposal，必须经普通 PM Command 和权限体系落库；拥有者动作仍需人工确认。
- 第三方宿主复用 `mcp-host`、`plugin-settings` 等公共包，不复制转发、项目解析或凭据存储实现。
- 登录、凭据切换、Agent 切换和服务启停由用户确认，不开放为模型可任意调用的普通 PM 工具。

## 公开协作

- 外部贡献通过 Issue 和 Pull Request，详见 `CONTRIBUTING.md`。
- 安全漏洞不提交公开 Issue，按 `SECURITY.md` 的通道报告。
- 不提交凭据、本机数据、内部地址、私有项目指针或真实用户信息；示例使用明显的占位值。
