# Unified Console

PM Platform 唯一全功能控制台。当前视图层为 React 19，通过 `@pm-platform/sdk` 操作 HTTP API；没有直接数据库访问、Core 状态机副本或宿主专用业务规则。

- 十个项目栏目：overview、briefs、items、milestones、releases、activity、decisions、members、audit、agents。
- 租户管理中心：`#/admin/overview|members|sessions|audit`，独立懒加载权限域。
- 账号 + 口令登录，HttpOnly Cookie 会话；邀请/重置码、配对码与访问令牌在「其他登录方式」中兜底。
- 界面为简体中文；状态/类型等显示标签集中在 `src/ui/labels.ts`；稳定实体 ID、API 字段、枚举 code、token、深链与幂等语义保持不变。

## 开发

```bash
pnpm --filter @pm-platform/console build
PM_API_TARGET=http://127.0.0.1:3000 pnpm --filter @pm-platform/console dev
```

Vite 页面将 `/v1` 代理到 `PM_API_TARGET`。浏览器令牌仅保存在内存；API base URL 和最近 Project ID 才可进入 localStorage。

本地生产入口直接托管 `dist/web`，Console 以 `location.origin` 同源访问 `/v1`，不启动 Vite 开发服务器或开启 CORS。生产构建关闭 sourcemap，静态层只提供 MIME 白名单文件并阻止路径穿越。部署步骤见 [部署运维](../../docs/OPERATIONS.md)。

## 契约

- 根入口：`mountConsole`，卸载句柄和相关类型。
- 路由：`#/projects/:projectId/...`、`#/admin/*`、`#/agent-authorize` 与稳定 Item 深链。
- 核心流程：Brief→Item→Milestone→Release prepare/publish/discard。
- 冲突：保留表单 draft，刷新后基于最新 revision 重新提交。
- 视觉与交互：悬浮外壳、命令面板、状态分布条、依赖图画板、移动端底部标签栏。

完整契约见 [Console 参考](../../docs/UI.md)。
