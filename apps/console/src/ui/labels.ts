/**
 * Display vocabulary for the Simplified Chinese console.
 *
 * These helpers translate only the visible label of a domain enum; they never
 * change the stored code, an API field or an entity identifier. Unknown values
 * fall through as their raw code so a future server enum is never hidden.
 */

export type Tone = "neutral" | "violet" | "teal" | "amber" | "coral" | "ink";

interface StatusMeta {
  readonly label: string;
  readonly tone: Tone;
}

const STATUS_META: Readonly<Record<string, StatusMeta>> = {
  captured: { label: "已记录", tone: "neutral" },
  discussing: { label: "讨论中", tone: "violet" },
  shaped: { label: "已成形", tone: "violet" },
  adopted: { label: "已采纳", tone: "teal" },
  parked: { label: "已搁置", tone: "amber" },
  rejected: { label: "已拒绝", tone: "coral" },
  todo: { label: "待办", tone: "neutral" },
  in_progress: { label: "进行中", tone: "violet" },
  done: { label: "已完成", tone: "teal" },
  cancelled: { label: "已取消", tone: "coral" },
  open: { label: "开放中", tone: "violet" },
  released: { label: "已发布", tone: "teal" },
  prepared: { label: "已准备", tone: "amber" },
  published: { label: "已发布", tone: "teal" },
  discarded: { label: "已取消", tone: "neutral" },
  completed: { label: "已完成", tone: "teal" },
  not_required: { label: "无需完成", tone: "neutral" },
  duplicate: { label: "重复", tone: "amber" },
  low: { label: "低", tone: "neutral" },
  medium: { label: "中", tone: "neutral" },
  high: { label: "高", tone: "amber" },
  urgent: { label: "紧急", tone: "coral" },
  blocked: { label: "已阻塞", tone: "amber" },
  proposed: { label: "待决策", tone: "amber" },
  accepted: { label: "已接受", tone: "teal" },
  superseded: { label: "已被取代", tone: "neutral" },
  unknown: { label: "未知", tone: "neutral" },
};

const KIND_LABELS: Readonly<Record<string, string>> = {
  feature: "功能",
  task: "任务",
  bug: "缺陷",
  chore: "杂务",
  epic: "史诗",
};

const ACTOR_KIND_LABELS: Readonly<Record<string, string>> = {
  user: "用户",
  agent: "代理",
  service: "服务",
  legacy: "遗留",
};

const ENTITY_TYPE_LABELS: Readonly<Record<string, string>> = {
  project: "项目",
  brief: "前置资产",
  item: "工作项",
  milestone: "里程碑",
  release: "发布",
  decision: "决策",
  principal: "主体",
  membership: "成员",
  repository: "仓库",
  change: "变更",
  workspace: "工作区",
  outbox: "发件箱",
};

const EXPECTATION_KIND_LABELS: Readonly<Record<string, string>> = {
  outcome: "成果",
  constraint: "约束",
  non_goal: "非目标",
};

const DISPOSITION_LABELS: Readonly<Record<string, string>> = {
  include: "包含",
  exclude: "排除",
};

const MEMBERSHIP_ROLE_META: Readonly<Record<string, StatusMeta>> = {
  owner: { label: "拥有者", tone: "violet" },
  maintainer: { label: "维护者", tone: "teal" },
  contributor: { label: "贡献者", tone: "ink" },
  viewer: { label: "查看者", tone: "neutral" },
  agent: { label: "代理", tone: "amber" },
};

const MEMBERSHIP_STATUS_META: Readonly<Record<string, StatusMeta>> = {
  active: { label: "有效", tone: "teal" },
  revoked: { label: "已撤销", tone: "neutral" },
};

const ACTION_LABELS: Readonly<Record<string, string>> = {
  "project.update": "更新项目",
  "project.updated": "更新项目",
  "project.policy.update": "变更项目策略",
  "project.created": "创建项目",
  "project.bootstrap": "初始化项目",
  "project.read": "读取项目",
  "brief.write": "更新前置资产",
  "brief.captured": "记录前置资产",
  "brief.expectation.confirm": "确认前置资产预期",
  "item.write": "更新工作项",
  "item.created": "创建工作项",
  "item.done": "完成工作项",
  "milestone.write": "更新里程碑",
  "milestone.created": "创建里程碑",
  "milestone.cancel": "取消里程碑",
  "milestone.cancelled": "取消里程碑",
  "release.prepare": "准备发布",
  "release.prepared": "准备发布",
  "release.publish": "发布版本",
  "release.published": "发布版本",
  "release.discard": "取消发布",
  "release.discarded": "取消发布",
  "brief.capture": "记录前置资产",
  "brief.update": "更新前置资产",
  "brief.link": "调整前置资产关联",
  "brief.transition": "变更前置资产状态",
  "brief.entry": "追加前置资产条目",
  "item.create": "创建工作项",
  "item.update": "更新工作项",
  "item.transition": "变更工作项状态",
  "item.block": "变更工作项阻塞",
  "milestone.create": "创建里程碑",
  "milestone.update": "更新里程碑",
  "decision.record": "记录决策",
  "decision.recorded": "记录决策",
  "decision.supersede": "取代决策",
  "membership.grant": "授予成员",
  "membership.changeRole": "变更成员角色",
  "membership.revoke": "撤销成员",
};

const ACTION_VERB_LABELS: Readonly<Record<string, string>> = {
  read: "读取",
  write: "更新",
  update: "更新",
  updated: "更新",
  record: "记录",
  recorded: "记录",
  captured: "记录",
  prepare: "准备",
  prepared: "准备",
  publish: "发布",
  published: "发布",
  create: "创建",
  created: "创建",
  claim: "认领",
  complete: "完成",
  done: "完成",
  grant: "授予",
  revoke: "撤销",
  changeRole: "变更角色",
  confirm: "确认",
  supersede: "取代",
  issue: "签发",
  bootstrap: "初始化",
};

/** History change kinds (B070): one row per created/status/field/link/entry. */
const HISTORY_CHANGE_LABELS: Readonly<Record<string, string>> = {
  created: "创建",
  status: "状态变更",
  field: "内容变更",
  link: "关联变更",
  entry: "追加条目",
};

export function historyChangeLabel(changeKind: string): string {
  return HISTORY_CHANGE_LABELS[changeKind] ?? changeKind;
}

/**
 * Field names a history row can carry. Unknown fields are shown verbatim so a
 * future server field stays readable instead of being hidden.
 */
const HISTORY_FIELD_LABELS: Readonly<Record<string, string>> = {
  title: "标题",
  statement: "用户原话",
  summary: "摘要",
  expectations: "前置预期",
  status: "状态",
  originBriefId: "所属前置资产",
  parentId: "父工作项",
  dependencies: "依赖",
  acceptance: "验收标准",
  branch: "分支",
  kind: "类型",
  priority: "优先级",
  objective: "目标",
  blocked: "阻塞",
  blockReason: "阻塞理由",
  completion: "完成记录",
  decisionIds: "关联决策",
  milestoneId: "里程碑",
  itemIds: "关联工作项",
  rationale: "理由",
  decidedAt: "决策时间",
  duplicateOf: "重复于",
  resolution: "完成方式",
};

export function historyFieldLabel(field: string): string {
  return HISTORY_FIELD_LABELS[field] ?? field;
}

export function statusLabel(status: string): string {
  return STATUS_META[status]?.label ?? status;
}

export function statusTone(status: string): Tone {
  return STATUS_META[status]?.tone ?? "neutral";
}

export function priorityLabel(priority: string): string {
  return STATUS_META[priority]?.label ?? priority;
}

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

export function actorKindLabel(kind: string): string {
  if (kind.length === 0) {
    return "未知";
  }
  return ACTOR_KIND_LABELS[kind] ?? kind;
}

export function entityTypeLabel(entityType: string | null | undefined): string {
  if (entityType === null || entityType === undefined || entityType.length === 0) {
    return "项目";
  }
  return ENTITY_TYPE_LABELS[entityType] ?? entityType;
}

export function expectationKindLabel(kind: string): string {
  return EXPECTATION_KIND_LABELS[kind] ?? kind.replaceAll("_", " ");
}

export function dispositionLabel(disposition: string): string {
  return DISPOSITION_LABELS[disposition] ?? disposition;
}

/**
 * Membership role vocabulary. Only the visible label is translated; an unknown
 * server role falls through as its raw code so it is never hidden.
 */
export function membershipRoleLabel(role: string): string {
  if (role.length === 0) {
    return "未知";
  }
  return MEMBERSHIP_ROLE_META[role]?.label ?? role;
}

export function membershipRoleTone(role: string): Tone {
  return MEMBERSHIP_ROLE_META[role]?.tone ?? "neutral";
}

export function membershipStatusLabel(status: string): string {
  if (status.length === 0) {
    return "未知";
  }
  return MEMBERSHIP_STATUS_META[status]?.label ?? status;
}

export function membershipStatusTone(status: string): Tone {
  return MEMBERSHIP_STATUS_META[status]?.tone ?? "neutral";
}

/**
 * Audit actions are stored as `<entity>.<verb>` codes. Known codes use a fixed
 * label; anything else is composed from the entity and verb vocabularies so a
 * future server action stays readable, and a code we cannot read at all is
 * returned verbatim rather than hidden.
 */
export function actionLabel(action: string): string {
  const known = ACTION_LABELS[action];
  if (known !== undefined) {
    return known;
  }
  const separator = action.indexOf(".");
  if (separator <= 0) {
    return action;
  }
  const verb = ACTION_VERB_LABELS[action.slice(separator + 1)];
  const entity = ENTITY_TYPE_LABELS[action.slice(0, separator)];
  return verb === undefined || entity === undefined ? action : `${verb}${entity}`;
}