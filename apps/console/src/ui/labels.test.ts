import { describe, expect, it } from "vitest";
import {
  actionLabel,
  actorKindLabel,
  dispositionLabel,
  entityTypeLabel,
  expectationKindLabel,
  kindLabel,
  priorityLabel,
  statusLabel,
  statusTone,
} from "./labels.js";

describe("status vocabulary", () => {
  it("translates known status codes without changing the code", () => {
    expect(statusLabel("in_progress")).toBe("进行中");
    expect(statusLabel("adopted")).toBe("已采纳");
    expect(statusLabel("prepared")).toBe("已准备");
    expect(statusLabel("not_required")).toBe("无需完成");
    expect(statusTone("done")).toBe("teal");
  });

  it("falls back to the raw code for a future enum", () => {
    expect(statusLabel("future_state")).toBe("future_state");
    expect(statusTone("future_state")).toBe("neutral");
    expect(priorityLabel("future_priority")).toBe("future_priority");
  });
});

describe("entity vocabulary", () => {
  it("translates kind labels while keeping unknown values visible", () => {
    expect(kindLabel("feature")).toBe("功能");
    expect(kindLabel("epic")).toBe("史诗");
    expect(kindLabel("future_kind")).toBe("future_kind");
  });

  it("labels actors, entity types, expectations and dispositions", () => {
    expect(actorKindLabel("agent")).toBe("代理");
    expect(actorKindLabel("")).toBe("未知");
    expect(actorKindLabel("future_actor")).toBe("future_actor");
    expect(entityTypeLabel("item")).toBe("工作项");
    expect(entityTypeLabel(null)).toBe("项目");
    expect(entityTypeLabel("future_type")).toBe("future_type");
    expect(expectationKindLabel("non_goal")).toBe("非目标");
    expect(expectationKindLabel("future_kind")).toBe("future kind");
    expect(dispositionLabel("exclude")).toBe("排除");
  });
});

describe("audit action vocabulary", () => {
  it("translates the audit actions the platform records", () => {
    expect(actionLabel("item.write")).toBe("更新工作项");
    expect(actionLabel("brief.write")).toBe("更新前置资产");
    expect(actionLabel("release.prepare")).toBe("准备发布");
    expect(actionLabel("decision.record")).toBe("记录决策");
    expect(actionLabel("membership.changeRole")).toBe("变更成员角色");
    expect(actionLabel("project.policy.update")).toBe("变更项目策略");
  });

  it("composes unmapped actions and keeps unreadable codes visible", () => {
    expect(actionLabel("project.read")).toBe("读取项目");
    expect(actionLabel("repository.create")).toBe("创建仓库");
    expect(actionLabel("future.verb")).toBe("future.verb");
    expect(actionLabel("weird")).toBe("weird");
  });
});