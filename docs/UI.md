# 控制台

状态：Living reference
最近核对：2026-12-14
权威：`apps/console` 的 router、views 与 controller。

## 1. 入口与形态

- 唯一全功能 UI，React 19 视图层；同源静态托管在 `apps/server`，只经标准浏览器交付。
- 路由是 hash 路由，URL 只携带稳定实体 ID 与封闭枚举，不含令牌、actor、租户或角色。
- 视图层与 controller、SDK 契约分离：`views/*` 只渲染，`application/controller.ts` 调 SDK 并持有草稿。
- `#/welcome` 是入口兜底，失效书签不会崩页面。

## 2. 栏目

项目内共 10 个栏目：

| 栏目 | 深链 | 内容 |
|---|---|---|
| 概览 | `#/projects/{id}/overview` | 项目状态、里程碑与进行中工作项 |
| 需求 | `#/projects/{id}/briefs` | Brief 列表与详情、expectations 确认、原话与讨论时间线（可追加讨论）、操作历史 |
| 工作项 | `#/projects/{id}/items` | 列表与依赖图两种模式、详情含操作历史 |
| 里程碑 | `#/projects/{id}/milestones` | 里程碑与其需求 |
| 发布 | `#/projects/{id}/releases` | 发布切片、prepare 分区与 publish 入口 |
| 动态 | `#/projects/{id}/activity` | 项目活动流 |
| 决策 | `#/projects/{id}/decisions` | 决策记录与替代关系、详情含操作历史 |
| 成员 | `#/projects/{id}/members` | 成员与角色；自动加入的 agent 成员标注来源用户 |
| 审计 | `#/projects/{id}/audit` | 分级审计明细 |
| Agent | `#/projects/{id}/agents` | 下属 agent 与凭据管理 |

工作项深链支持稳定过滤提示：`#/projects/{id}/items/{itemId}` 只在 items 栏目有意义，格式非法时回退列表而不是抛错。

租户管理中心为 `#/admin/{section}`，四个分栏：overview、members、sessions、audit。

授权确认页为 `#/agent-authorize`，携带 CLI 的授权请求参数，供用户确认后签发一次性授权码。

## 3. 会话与恢复

- 账号口令登录后由 HttpOnly Cookie 会话保持；刷新时 `GET /v1/console-session` 静默恢复。
- 单人模式按 `/healthz` 的 `profile` 隐藏账号登录、成员与租户管理中心，改由服务端派生的单一 owner 身份工作。
- 已连接但尚无项目的当前会话是正常空状态：界面显示“未选择项目”，列出拥有者可见项目供显式选择或创建；不自动打开第一个项目、不自动创建项目或写绑定。Solo 首次启动即处于此状态，直到用户创建或打开项目。
- 会话失效时回到登录页，不在 URL 或本地存储保留令牌。

## 4. 冲突与草稿

- 写操作使用 SDK 的读集模式；冲突时保留用户输入与草稿，重新读取后让用户确认，不静默覆盖。
- 网络失败可重试，重试复用同一幂等键；成功后不再重复提交。
- 加载、错误与空态由统一反馈条与 DomSlot 承载；模态打开时背景不做交互。

## 5. 权限

- 按钮与栏目的隐藏只是体验；每个动作仍由服务端按项目角色重新鉴权。
- 无权限动作返回 4xx 并提示，前端不自行推断角色。

## 6. 验证边界

- 真实验收以拥有者在浏览器中的操作为准；组件测试与 E2E 通过不等于页面已验收。
- 仅实测 Chromium 系浏览器，Safari 与 iOS 未做真机验证。
