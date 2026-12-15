# 领域与数据

状态：Living reference
最近核对：2026-12-14
适用范围：schema 15（`packages/storage/src/schema.ts`）及之后
权威：本节描述 `packages/core` 的规则与 `packages/storage` 的持久化；代码是唯一事实来源。

## 1. 三层职责

| 层 | 位置 | 负责 | 不负责 |
|---|---|---|---|
| 领域 | `packages/core` | 实体、状态机、命令纯函数、不变量、角色矩阵 | I/O、事务、传输、时钟 |
| 存储 | `packages/storage` | 事务、条件 revision、幂等、审计、Outbox、迁移 | 领域规则 |
| 应用 | `apps/server` | 鉴权、编排、事件、外部调用 | 复制领域规则 |

命令都是纯函数：接收实体快照与输入，返回新实体或抛 `DomainError`。时间与 ID 由调用方注入。

## 2. 实体

| 实体 | 作用 | 关键点 |
|---|---|---|
| Project | 项目 | 有 revision，作为提交排队号与审计时钟 |
| Principal | 主体 | kind 为 `user` / `agent` / `service`；agent 有 `ownerPrincipalId`，创建后不可转移，可冻结 |
| Membership | 成员关系 | role 为 `owner` / `maintainer` / `contributor` / `viewer` / `agent`；status 为 `active` / `revoked` |
| Brief | 需求 | 唯一需求权威，承载 expectations 与里程碑归属 |
| Item | 工作项 | 不挂里程碑，通过不可变的 `originBriefId` 跟随需求 |
| Milestone | 里程碑 | `open` / `released` / `cancelled` |
| Release | 发布切片 | `prepared` / `published` / `discarded`，按需求分区 |
| Decision | 决策 | `proposed` / `accepted` / `superseded`，有业务时间 `decidedAt` |
| BriefEntry | 需求时间线条目 | `statement` / `discussion`；只追加，statement 是捕获时写入的首条，创建后不可改写 |
| EntityHistory | 实体操作历史 | 只追加：`created` / `status` / `field` / `link` / `entry`；作者由服务端派生 |
| 审计、幂等、Outbox | 基础设施实体 | 只追加；审计不含凭据与令牌 |

归属链固定为 **Milestone → Brief → Item**：`Brief.milestoneId` 是需求进入发布范围的唯一归属，Item 跟随需求的 `originBriefId`。

## 3. 状态机

**Brief**（无终态：adopted 与 rejected 都是评审结论，可被修正后重开）

```text
captured    -> discussing | shaped | parked | rejected
discussing  -> captured | shaped | parked | rejected
shaped      -> discussing | adopted | parked | rejected
parked      -> discussing | rejected
adopted     -> discussing | shaped | parked
rejected    -> discussing
```

进入 `adopted` 需要已有 Item 或 Decision 链接。评审结论不冻结内容：只有已发布里程碑冻结需求与既有工作项。

**Item**：`todo` → `in_progress` → `done`；任意状态可转 `cancelled`。转 `in_progress` 要求依赖全部 done 且未被 block；转 `done` 需要 completion，含 `resolution` 与 `evidenceRefs`。

**Milestone**：`open` → `released`；`open` → `cancelled`。release 后冻结其需求与既有工作项。

**Release**：`prepared` → `published` 或 `discarded`。publish 只翻转状态并写审计，不创建 tag、不部署、不写 Outbox。

**Decision**：`proposed` → `accepted`；被新决策替代时转 `superseded`。

## 4. 命令

| 命令 | 作用 | 关键规则 |
|---|---|---|
| `captureBrief` | 建需求 | statement 原样保存，创建后不可变 |
| `updateBrief` | 改标题、摘要、expectations | 评审终态可修正；statement 不在此命令内；已发布里程碑拒绝（`BRIEF_PUBLISHED_FROZEN`） |
| `linkBrief` | 追加或移除 Decision、设置或清空里程碑 | 已发布里程碑拒绝改挂；同一调用内移除优先且幂等 |
| `transitionBrief` | 迁移需求状态 | 按 §3 图；adopted 需已有链接 |
| `appendBriefEntry` | 追加一条讨论条目 | 只追加；statement 首条由捕获写入，不能通过该命令产生 |
| `listBriefEntries` | 读需求时间线 | 按序列升序，游标分页 |
| `listEntityHistory` | 读 Brief / Item / Decision 历史 | 按序列升序，游标分页，含双维度操作人 |
| `appendBriefItem` | 维护 `itemIds` 派生投影 | 由系统派生，不作为归属依据 |
| `createItem` | 建工作项 | 需求须 shaped 或 adopted；`originBriefId` 创建后不可变 |
| `updateItem` | 改标题、目标、依赖、branch、归属等 | 不接收状态与完成信息；改 `originBriefId` 需目标需求 shaped 或 adopted 且未发布冻结 |
| `transitionItem` | 迁移工作项 | 依赖与 block 校验；done 需 completion |
| `blockItem` | 置或清阻塞标记 | 记录 blockReason |
| `createMilestone` / `updateMilestone` / `cancelMilestone` | 里程碑 | released 后冻结 |
| `prepareRelease` | 按需求分区准备发布 | included 与 excluded 必须恰好覆盖快照 |
| `publishRelease` / `discardRelease` | 发布或丢弃 | 仅项目 owner 可执行 |
| `recordDecision` / `supersedeDecision` | 决策 | decidedAt 是业务时间 |
| `createPrincipal`、`grantMembership`、`changeMembershipRole`、`revokeMembership`、`changePrincipalFrozenState` | 身份与成员 | 即时生效；owner 仅限 user |

## 5. 不变量

1. 归属链是 Milestone → Brief → Item；Item 不直接挂里程碑。
2. 需求进入 `adopted` 必须已有 Item 或 Decision 链接。
3. `publish` 之后，里程碑、需求与既有工作项一起冻结：不可更新、不可迁移、不可新增工作项、不可改挂里程碑。
4. 工作项依赖必须全部 done 才能开工；同一工作项不能被并发改为两个状态。
5. 发布分区必须闭合：快照内每个需求要么被包含，要么带非空原因被排除；被包含需求至少一个 Item 且全部 done。
6. 权限按动作判定：`project.read`、`brief.write`、`item.write`、`milestone.write`、`release.prepare`、`release.publish`、`release.discard` 等；publish 与 discard 只授予 owner。
7. agent 代表用户时，权限取 agent 与用户项目角色的交集；声明不扩大权限。
8. 所有写命令都需要幂等键；同一键重放返回原结果，不产生第二份实体或事件。
9. 需求条目与实体历史只追加：不提供更新或删除，作者与所属用户由服务端从 AuditContext 派生，时间取命令的 `occurredAt`；时间线写入与业务写入同事务，失败整体回滚。
10. `Brief.itemIds` 是派生投影：Storage 按 Item 的 `originBriefId` 重算，调用方不能直接写入。

## 6. 并发与冲突

- 项目 `revision` 是提交排队号与审计时钟；每个写请求在事务内锁项目行。
- 冲突判定用命令读集中的**实体版本**，不是项目 revision。写命令可带 `expectedVersions`（`entityType` / `entityId` / `version`）；省略时退回项目 `expectedRevision` 条件。
- 实体行按 insert 置 1，replace 或 touch 递增 `entities.version`。
- 需求内创建以 `Brief.version` 为创建锚：同需求并发创建只有一个成功，后来者重读后复用已有条目。
- 冲突返回 `REVISION_CONFLICT`，附带期望与实际版本；调用方重新读取后基于最新版本重试，不静默覆盖。

## 7. 存储

schema 版本为 **15**，`SCHEMA_VERSION` 是权威。数据库版本高于二进制时拒绝启动，不提供自动 downgrade。

| 分组 | 主要表 |
|---|---|
| 核心 | `projects`、`principals`、`memberships`、`entities`、`audit_events`、`idempotency_records`、`outbox_events` |
| 身份与治理 | `principal_credentials`、`user_credentials`、`agent_credentials`、`auth_invitations`、`console_pairings`、`console_sessions`、`tenant_agent_policies`、`agent_applications`、`agent_authorization_codes`、`tenant_audit_events` |
| 时间线与历史 | `brief_entries`、`entity_history`、`membership_auto_grants`；前两张只追加，第三张记成员自动授权 provenance |
| 旧数据 | `legacy_imports`、`legacy_events`、`schema_migrations`；`workspace_credentials` 已在版本 14 删除 |

15 个 migration 依次覆盖：核心事务存储、Git 关联、旧数据、GitHub 同步、发布绑定、加固、历史工作区凭据、控制台配对与会话、身份与租户审计、下属 agent 归属与凭据、实体版本读集、用户级凭据与治理、浏览器授权码；版本 14 删除上述 Git 关联与工作区凭据表；版本 15 新增需求条目与实体历史，并为既有 Brief 回填首条原话与创建历史。

工作实体以 JSON 存放在 `entities` 中，按 `entityType` 与 `entityId` 定位；审计、幂等与 Outbox 只追加。外部副作用在事务内写 Outbox，提交后异步执行，不在事务内等待网络。

## 8. 错误

- `REVISION_CONFLICT`：版本不匹配，`error.conflicts` 列出期望与实际版本。
- `RELEASE_PARTITION_INCOMPLETE`：发布分区未覆盖快照全部需求。
- `BRIEF_PUBLISHED_FROZEN`：所属里程碑已发布，需求内容与归属被冻结；评审终态不触发该错误。
- `DomainError` 携带稳定错误码与字段定位；接入层映射为 HTTP 4xx，不把内部细节写进响应。
