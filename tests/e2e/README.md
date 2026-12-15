# End-to-End Tests

当前 E2E 聚焦统一 Console 的垂直业务流程与真实宿主无关的浏览器行为；第三方真实宿主与产品 AI 未纳入自动化。

## Console E2E

`tests/e2e/console-flow.test.ts` 使用真实 PGlite、真实 `node:http` 服务（监听 `127.0.0.1:0`）、共享 SDK 和 happy-dom 中真实挂载的 `@pm-platform/console`，覆盖：

- 配对码登录 → 项目选择 → Brief → Milestone → Item → Brief link/transition → Item complete → Release prepare 的完整 DOM 垂直流程，并用独立 `PmClient` 校验实体、revision、审计投影与深链。
- 账号登录、Cookie 会话重挂载恢复与租户管理面（建成员、一次性邀请码、停用撤销会话）。
- `REVISION_CONFLICT` 后逐字段保留 Brief draft，`refresh-keep-draft` 后仍保留，并以新 revision/新幂等键成功提交。
- 不完整 milestone item 集合时 UI 不发出 Release prepare；owner 发布需输入版本号确认；Release exclude 必须填写 reason。
- 恶意实体标题只形成文本、不形成可执行 DOM；Bearer token 不进入 URL、localStorage 或页面文本。

运行：

```bash
# 根命令先构建所有公共入口，再运行 E2E
pnpm test:e2e
# 或只运行本文件
pnpm exec vitest run --config vitest.e2e.config.mts tests/e2e/console-flow.test.ts
```

`pnpm test:e2e` 通过 `@pm-platform/console` 公共根解析构建后的 `dist/index.js`，因此根命令会先执行 `pnpm build`，再启动 Vitest。测试环境为 happy-dom，真实 PGlite 和 `node:http` 服务器在每个测试内独立创建并在结束后关闭。

边界：happy-dom 不等价于真实浏览器，PGlite 不等价于生产 PostgreSQL，注入的 Bearer 认证器不等价于生产认证 Provider；该套件只证明源码层面的组合行为，不代表部署或生产认证已验收。测试通过 `mountConsole({ root, apiBaseUrl?, fetchImpl })` 的公开入口和稳定 `data-testid` 驱动 DOM，不修改 `apps/console` 实现。