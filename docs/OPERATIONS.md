# 部署运维

状态：Living reference
最近核对：2026-12-14
权威：`deploy/local/pm-local.ps1`、`apps/cli`、`apps/server/src/solo*.ts`、`packages/embedded-pg`。

## 1. 两种 profile

| | 团队模式 | 单人模式 |
|---|---|---|
| 存储 | 独立 EDB PostgreSQL | 嵌入式 PostgreSQL（`packages/embedded-pg`），数据目录独占 |
| 身份 | 账号口令、邀请、配对码、`uat-` 与 `agt-` | 服务端派生的单一 owner，回环免登录 |
| 启动 | `pm-local.ps1 install` 注册当前用户计划任务 | `pm solo start` |
| 监听 | 默认 `127.0.0.1` | 仅回环 |
| 隔离 | 独立数据目录、凭据文件与端口 | 独立数据目录、凭据文件与端口 |

两种 profile 复用同一份迁移清单与同一个控制台，可同机共存。端口由 `PM_PORT`、`PM_POSTGRES_PORT` 决定，本地默认控制台为 3000。

## 2. 团队模式

```powershell
.\deploy\local\pm-local.ps1 install          # 首次安装：注册计划任务与 PostgreSQL
.\deploy\local\pm-local.ps1 status           # 状态，不显示秘密
.\deploy\local\pm-local.ps1 start|stop|restart
.\deploy\local\pm-local.ps1 migrate          # 重入执行固定 migration 清单
.\deploy\local\pm-local.ps1 mcp              # stdio MCP 入口
.\deploy\local\pm-local.ps1 token            # 取本机 owner 令牌
.\deploy\local\pm-local.ps1 backup [ -BackupFile <path> ]
.\deploy\local\pm-local.ps1 restore -BackupFile <path> [ -TargetDatabase <name> ]
.\deploy\local\pm-local.ps1 import-legacy -LegacyFile <path>
.\deploy\local\pm-local.ps1 uninstall
```

安装后用 `pm auth login --server http://127.0.0.1:3000` 建立 Agent 凭据。

## 3. 单人模式

```powershell
pm solo start     # 启动嵌入式 PostgreSQL 与回环服务；只初始化 owner，不创建项目或项目指针
pm solo status    # 运行状态与端口
pm solo open      # 打开控制台
pm solo stop      # 停止，保留数据
```

单人模式不要求登录：回环来源、无 Authorization、`/v1` 前缀与 `X-PM-Console: 1` 四条件缺一不可；`/mcp` 仍然需要真实凭据。`pm auth login --server http://127.0.0.1:3100` 识别到 Solo 后也直接走本机回环签发，不打开浏览器授权页。

首次启动的 Solo 只有一个 owner 身份，`/v1/console-session` 的项目列表为空（界面显示“未选择项目”），不会自动创建或选中项目，也不会写 `.pm/project.json`。拥有者在 Console 创建项目后，显式执行 `pm project init <projectId> --mode solo` 把仓库绑定到该项目；`pm connection use --name <id> --mode <solo|team>` 在当前宿主寻址的凭据文件内同时选择匹配的模式与连接。团队与 Solo 的数据、凭据、端口各自独立，同名字符串不是同一条记录；旧 v1 指针与既有项目保留，不自动迁移或删除。两份凭据文件互不覆盖：切换部署目标时还需让宿主使用目标模式的凭据文件（Solo 或团队的启动环境）。

## 4. 备份与恢复

- `backup` 生成带时间戳的 PostgreSQL 转储与校验文件；`restore` 默认恢复到独立库名，绝不覆盖 `pm_platform`。
- 升级前必须先备份并验证独立库恢复；单人模式备份在其数据目录内完成。
- 数据目录与凭据文件不要提交到版本库；凭据文件只依赖用户目录权限保护。

## 5. 升级

```text
备份 → 停服务 → 更新源码 → pnpm install --frozen-lockfile → pnpm build
→ pm-local.ps1 migrate 或 pm solo start（solo 组合根先迁移后监听）
→ 检查 /readyz 的 schemaVersion
```

数据库版本高于二进制时服务拒绝启动；不提供自动 downgrade，只能从备份恢复。实际部署版本以 `/readyz` 的 `schemaVersion` 为准。

迁移只追加并按固定清单执行。需求条目、实体历史和成员自动授权等只追加数据由迁移回填时，不得修改既有业务事实或伪造操作者；新路由只在对应 schema 就绪后开放。

## 6. 故障排查

| 现象 | 处理 |
|---|---|
| 启动失败且提示 schema 过高 | 二进制过期；升级源码后重建，或从备份恢复 |
| `/readyz` 不就绪 | 查看服务日志与 PostgreSQL 是否在监听；团队模式先 `status` 再 `migrate` |
| 端口被占用 | 改 `PM_PORT` 或停止占用进程；单人模式与团队模式不要共用端口 |
| 单人模式数据被锁 | 同一数据目录只允许一个实例；先 `pm solo stop` |
| Agent 连不上 | 见 [Agent 接入](INTEGRATION.md) 的排障表 |

凭据、令牌与连接串不写入日志、文档或提交；排障时只记录脱敏错误码。
